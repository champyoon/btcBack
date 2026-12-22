// Local disposable container only. Never accepts connection strings or secrets.
const { spawnSync, spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const container = 'btcback-payout-check';
const args = ['exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','btcback_payout_test'];
const member = '11111111-1111-4111-8111-111111111111';
const key = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12,'0')}`;
const auth = `set local role authenticated;select set_config('request.jwt.claim.sub','${member}',true);`;
const reserve = n => `select public.reserve_payout(1000,'fixture@wallet.example','${key(n)}');`;
const memberCall = sql => `begin;${auth}${sql}commit;`;
function run(sql, error) {
  const p=spawnSync('docker',args,{input:sql,encoding:'utf8',timeout:30000});
  if(error) {assert.notEqual(p.status,0);assert.match(p.stderr,error);}
  else assert.equal(p.status,0,p.stderr||p.error?.message);
  return p.stdout.trim();
}
function start(sql) {
  const child=spawn('docker',args);let out='',err='';
  child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);
  const done=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>resolve({code,out,err}));});
  child.stdin.end(sql);return done;
}
const sleep = ms=>new Promise(r=>setTimeout(r,ms));
async function until(sql) {
  for(let i=0;i<50;i++){if(run(sql)==='t')return;await sleep(100);}
  throw Error('Expected actual PostgreSQL lock state not observed');
}
function reset() {
  run('delete from payout_attempts;delete from payout_allocations;delete from payouts;');
}
function balance() {
  const output=run(memberCall('select public.get_payout_balance();'));
  return JSON.parse(output.split('\n').find(line=>line.startsWith('{')));
}
async function race(name,first,second,{rollback=false,error=null}={}) {
  reset();
  const a=start(`set application_name='payout_check_A';set statement_timeout='20s';begin;${first}select pg_sleep(8);${rollback?'rollback':'commit'};`);
  await until("select exists(select 1 from pg_stat_activity where application_name='payout_check_A' and wait_event='PgSleep');");
  const b=start(`set application_name='payout_check_B';set statement_timeout='20s';begin;${second}commit;`);
  await until("select exists(select 1 from pg_stat_activity where application_name='payout_check_B' and cardinality(pg_blocking_pids(pid))>0);");
  const pids=run("select application_name||':'||pid from pg_stat_activity where application_name in ('payout_check_A','payout_check_B') order by application_name;");
  const [ra,rb]=await Promise.all([a,b]);assert.equal(ra.code,0,ra.err);
  if(error){assert.notEqual(rb.code,0);assert.match(rb.err,error);}else assert.equal(rb.code,0,rb.err);
  assert.equal(run('select count(*) from payouts;'),'1');
  assert.equal(run('select sum(allocated_sats) from payout_allocations;'),'1000');
  assert.equal(balance().available_sats,'0');
  console.log(`PASS ${name}; observed independent blocked backends ${pids.replaceAll('\n',', ')}`);
}
(async()=>{
  const inspect=spawnSync('docker',['inspect',container,'--format','{{.HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}}'],{encoding:'utf8'});
  assert.equal(inspect.status,0);assert.match(inspect.stdout,/^none (null|\{\})\s*$/);
  assert.equal(run('select current_database();'),'btcback_payout_test');
  console.log(run('select version();'));
  await race('distinct keys reject overdraft',auth+reserve(1),auth+reserve(2),{error:/payout_insufficient_balance/});
  await race('same key returns same payout',auth+reserve(1),auth+reserve(1));
  await race('first transaction rollback lets second reserve',auth+reserve(1),auth+reserve(2),{rollback:true});
  const confirm='select public.confirm_eligible_shopping_rewards();';
  const sync=`select public.sync_coupang_rewards('${member}','[]'::jsonb,100000000,clock_timestamp(),'upbit');`;
  await race('confirmation then reservation',confirm,auth+reserve(1));
  await race('reservation then confirmation',auth+reserve(1),confirm);
  await race('sync then reservation',sync,auth+reserve(1));
  await race('reservation then sync',auth+reserve(1),sync);
  for(const role of ['anon','authenticated','service_role']) {
    for(const table of ['payouts','payout_allocations','payout_attempts','payout_policy']) {
      for(const perm of ['INSERT','UPDATE','DELETE','TRUNCATE'])
        assert.equal(run(`select has_table_privilege('${role}','public.${table}','${perm}');`),'f');
      if(role==='service_role')run(`begin;set local role ${role};select * from public.${table};rollback;`);
      else run(`begin;set local role ${role};select * from public.${table};rollback;`,/permission denied/);
    }
    for(const [fn,allowed] of [['get_payout_balance()',role==='authenticated'],['reserve_payout(bigint,text,uuid)',role==='authenticated'],
      ['cancel_reserved_payout(uuid)',role==='service_role'],['payout_member()',false],['payout_balance_for_user(uuid)',false]])
      assert.equal(run(`select has_function_privilege('${role}','public.${fn}','EXECUTE');`),allowed?'t':'f');
    run(`begin;set local role ${role};update payouts set status='UNKNOWN';rollback;`,/permission denied/);
  }
  assert.equal(run(memberCall('select count(id) from payouts;')).split('\n').at(-1),'1');
  run(memberCall('select invoice from payouts;'),/permission denied/);
  run("begin;set local role anon;select get_payout_balance();rollback;",/permission denied/);
  run("begin;set local role authenticated;select get_payout_balance();rollback;",/authentication_required/);
  const outsider=memberCall("select set_config('request.jwt.claim.sub','22222222-2222-4222-8222-222222222222',true);select count(id) from payouts;");
  assert.equal(run(outsider).split('\n').at(-1),'0');
  console.log('PASS role ACL, real role operations, own-row RLS and sensitive-column denial');
  for(const state of ['RESERVED','SENDING','UNKNOWN','SUCCEEDED','FAILED','CANCELLED']) {
    run(`update payouts set status='${state}',completed_at=${['SUCCEEDED','FAILED','CANCELLED'].includes(state)?'now()':'null'};`);
    const b=balance();assert.equal(b.available_sats,['FAILED','CANCELLED'].includes(state)?'1000':'0');
    assert.equal(b.reserved_sats,['RESERVED','SENDING','UNKNOWN'].includes(state)?'1000':'0');
    assert.equal(b.paid_sats,state==='SUCCEEDED'?'1000':'0');
    assert.equal(BigInt(b.available_sats)+BigInt(b.reserved_sats)+BigInt(b.paid_sats),1000n);
    assert.equal(run('select count(*) from payouts p where p.amount_sats<>(select sum(allocated_sats) from payout_allocations a where a.payout_id=p.id);'),'0');
  }
  console.log('PASS six lifecycle state invariants (owner-seeded, no payment sender)');
  reset();run(memberCall(reserve(3)));
  const id=run('select id from payouts;');
  run(`begin;set local role service_role;select cancel_reserved_payout('${id}');commit;`);
  assert.equal(balance().available_sats,'1000');
  run(memberCall(reserve(4)));run('update payouts set status=\'UNKNOWN\',completed_at=null where status=\'RESERVED\';');
  const unknown=run("select id from payouts where status='UNKNOWN';");
  run(`begin;set local role service_role;select cancel_reserved_payout('${unknown}');commit;`,/release_requires_review/);
  console.log('PASS service-only safe cancellation; UNKNOWN remains reserved');
  console.log('ALL POSTGRES CHECKS PASS');
})().catch(error=>{console.error(error);process.exitCode=1;});
