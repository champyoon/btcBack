// node scripts/check-payout-dispatch-postgres.cjs (Docker Desktop, local postgres:17 image)
'use strict';
const assert = require('node:assert/strict');
const {spawn, execFileSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const db = 'btcback_payout_test';
let container;
const docker = (args, input) => execFileSync('docker', args, {
  encoding:'utf8', input, stdio:['pipe','pipe','pipe'], timeout:90000
}).trim();
const args = () => ['exec','-i',container,'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-d',db];
function sql(query, expected) {
  let result;
  try { result = docker(args(), query+'\n'); }
  catch (error) {
    if (!expected) throw error;
    assert.match(error.stderr, expected);
    return;
  }
  assert.ok(!expected, 'Expected SQL error '+expected);
  return result;
}
const member = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const pending = '33333333-3333-4333-8333-333333333333';
const addr = 'tester@wallet.example';
const key = n => '00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const params = (n=1,user=member,amount=1000) => `'${user}','${key(n)}',${amount},'${addr}'`;
const reserve = (...values) => `select payout_dispatch_snapshot(${params(...values)});`;
const claim = (event='b',balance=1005000) => `select begin_payout_dispatch(${params()},1,${balance},5000,
  'mock-invoice',repeat('a',64),repeat('${event}',64),clock_timestamp()+interval '10 minutes');`;
const finish = (result,event='b') => `select finish_payout_dispatch((select id from payouts),
  repeat('${event}',64),repeat('a',64),'${result}',${result==='SUCCEEDED'?1234:'null'});`;
const cancel = 'select cancel_reserved_payout((select id from payouts));';
const svc = (query, expected) => sql('set role service_role;'+query,expected);
const auth = (query,user=member,expected) => sql(`set role authenticated;set "request.jwt.claim.sub"='${user}';`+query,expected);
const clear = () => sql('truncate payout_allocations,payout_attempts,payouts;');
function ledger(status,attempt=true) {
  const balance = JSON.parse(auth('select get_payout_balance();'));
  const held = ['RESERVED','SENDING','UNKNOWN'].includes(status);
  const paid = status==='SUCCEEDED';
  assert.deepEqual([balance.available_sats,balance.reserved_sats,balance.paid_sats],
    [held||paid?'0':'1000',held?'1000':'0',paid?'1000':'0']);
  assert.equal(sql(`select p.status,sum(a.allocated_sats),coalesce(t.status,'-'),p.completed_at is not null
    from payouts p join payout_allocations a on a.payout_id=p.id
    left join payout_attempts t on t.payout_id=p.id group by p.id,t.id;`),
    [status,1000,attempt?status:'-',held?'f':'t'].join('|'));
}
async function poll(check) {
  const deadline=Date.now()+30000;
  do {
    const value=check();
    if (value) return value;
    await sleep(100);
  } while(Date.now()<deadline);
  throw Error('session or blocking lock not observed');
}
function session(name,query) {
  const child=spawn('docker',args());
  let out='',err='';
  child.stdout.on('data',d=>out+=d);
  child.stderr.on('data',d=>err+=d);
  child.stdin.on('error',()=>{}); // exit checked below, including deliberate disconnect
  const done=new Promise(resolve=>child.on('close',code=>resolve({code,out:out.trim(),err})));
  child.stdin.write(`set application_name='${name}'; set statement_timeout='60s';
    set idle_in_transaction_session_timeout='80s'; begin; set local role service_role; ${query}\n`);
  return {child,done};
}
async function race(label,first,second,{end='commit',error}={}) {
  const a=session('dispatch_A',first);
  let b;
  try {
    const pid=await poll(()=>sql(`select pid from pg_stat_activity where application_name='dispatch_A'
      and state='idle in transaction' and pid in (select pid from pg_locks where locktype='advisory'
        and classid=20261005 and objid=1 and granted);`));
    b=session('dispatch_B',second);
    b.child.stdin.end('commit;\n');
    const evidence=await poll(()=>sql(`select pid,pg_blocking_pids(pid),wait_event from pg_stat_activity
      where application_name='dispatch_B' and ${pid}=any(pg_blocking_pids(pid));`));
    console.log(label,'waiter|blockers|wait_event',evidence,end);
    if(end==='disconnect') {
      assert.equal(sql(`select pg_terminate_backend(pid,5000) from pg_stat_activity
        where pid=${pid} and application_name='dispatch_A' and datname=current_database();`),'t');
      // Idle psql can exit on stdin EOF without reading the server's disconnect notice.
      assert.equal(sql(`select count(*) from pg_stat_activity where pid=${pid};`),'0');
    }
    a.child.stdin.end(end==='disconnect'?'':end+';\n');
    const [left,right]=await Promise.all([a.done,b.done]);
    if(end!=='disconnect') assert.equal(left.code,0,left.err);
    if(error) {assert.notEqual(right.code,0);assert.match(right.err,error);}
    else assert.equal(right.code,0,right.err);
    return [left.out,right.out];
  } finally {
    a.child.stdin.end();
    b?.child.stdin.end();
  }
}
function install() {
  const fixture=path.resolve(__dirname,'../tests/postgres/payout-fixture.sql');
  const source=readFileSync(fixture,'utf8').replace(/^\\ir (\S+)/gm,
    (_,file)=>readFileSync(path.resolve(path.dirname(fixture),file),'utf8'));
  sql(source);
  assert.equal(sql("select has_function_privilege('authenticated','reserve_payout(bigint,text,uuid)','execute');"),'t');
  sql(readFileSync(path.resolve(__dirname,'../supabase/migrations/202612120001_payout_dispatch.sql'),'utf8'));
  sql(`insert into auth.users values ('${other}','second@example.test',now()),('${pending}','pending@example.test',now());
    update profiles set member_status='APPROVED' where id='${other}';
    insert into rewards(user_id,source_type,source_txn_key,amount_sats,status,confirmed_at)
      values('${other}','ATTENDANCE','TEST-SECOND',1000,'CONFIRMED',now());`);
}
function permissions() {
  assert.equal(sql(`select count(*) from pg_class where relnamespace='public'::regnamespace and relrowsecurity
    and relname in ('payouts','payout_policy','payout_allocations','payout_attempts');`),'4');
  assert.equal(sql(`select count(*) from pg_proc where pronamespace='public'::regnamespace and prosecdef
    and 'search_path=""'=any(proconfig) and proname in ('payout_dispatch_snapshot','begin_payout_dispatch',
      'finish_payout_dispatch','cancel_reserved_payout')
    and has_function_privilege('service_role',oid,'execute')
    and not has_function_privilege('authenticated',oid,'execute')
    and not has_function_privilege('anon',oid,'execute');`),'4');
  assert.equal(sql(`select count(*) from pg_index where indisvalid and indisunique and indexrelid in
    ('payout_attempts_unresolved_idx'::regclass,'payouts_user_id_idempotency_key_key'::regclass,
     'payouts_payment_hash_key'::regclass,'payout_attempts_nwc_request_event_id_key'::regclass);`),'4');
  for(const role of ['anon','authenticated','service_role']) {
    assert.equal(sql(`select count(*) from pg_class where relnamespace='public'::regnamespace
      and relname in ('payouts','payout_policy','payout_allocations','payout_attempts')
      and has_table_privilege('${role}',oid,'INSERT,UPDATE,DELETE,TRUNCATE');`),'0');
    sql(`set role ${role};update payouts set status='SENDING';`,/permission denied/);
  }
  const direct=`select reserve_payout(1000,'${addr}','${key(1)}');`;
  for(const q of [direct,reserve(),claim(),finish('FAILED'),cancel]) {
    auth(q,member,/permission denied/);
    sql('set role anon;'+q,/permission denied/);
  }
  svc(direct,/permission denied/);
  svc(reserve(1,pending),/payout_member_not_approved/);
  auth('select get_payout_balance();',pending,/payout_member_not_approved/);
  sql('set role anon; select get_payout_balance();',/permission denied/);
  console.log('PASS server-only dispatch, member gates, ACL, RLS flags and unique indexes');
}
async function verify() {
  install();
  permissions();
  assert.equal(JSON.parse(svc(reserve(1,member,1001))).status,'amount');
  svc(reserve(1,member,999),/payout_below_minimum/);
  for(const user of [member,other]) {
    await race(user===member?'same member':'different members',reserve(),reserve(2,user),{error:/wallet_busy/});
    ledger('RESERVED',false);
    clear();
  }
  const [one,two]=await race('same key',reserve(),reserve());
  const id=JSON.parse(one).reservation_id;
  assert.ok(id);
  assert.deepEqual(JSON.parse(two),{status:'RESERVED'});
  svc(reserve(1,member,1001),/payout_idempotency_conflict/);
  assert.equal(auth('select id from payouts;'),id);
  assert.equal(auth('select id from payouts;',other),'');
  auth('select invoice from payouts;',member,/permission denied/);
  svc(cancel); svc(cancel);
  ledger('CANCELLED',false);
  clear();
  await race('aborted reservation',reserve(2),reserve(),{end:'rollback'});
  ledger('RESERVED',false);
  svc(claim('b',1004999),/wallet_unavailable/);
  svc(claim('x'),/violates check constraint/);
  ledger('RESERVED',false);
  assert.equal(sql('select count(*) from payouts where invoice is not null or payment_hash is not null;'),'0');
  const [win,lose]=await race('execution claim',claim(),claim('c'));
  assert.equal(JSON.parse(win).dispatch_id,sql('select id from payouts;'));
  assert.deepEqual(JSON.parse(lose),{status:'SENDING'});
  ledger('SENDING');
  svc(reserve(2,other),/wallet_busy/);
  svc(cancel,/release_requires_review/);
  svc(finish('FAILED','c'),/attempt_mismatch/);
  assert.deepEqual(JSON.parse(svc(claim())),{status:'SENDING'});
  const [,afterLoss]=await race('lost result transaction',finish('SUCCEEDED'),claim(),{end:'disconnect'});
  assert.deepEqual(JSON.parse(afterLoss),{status:'SENDING'});
  ledger('SENDING');
  assert.equal(svc(finish('UNKNOWN')),'UNKNOWN');
  ledger('UNKNOWN');
  assert.deepEqual(JSON.parse(svc(claim())),{status:'UNKNOWN'});
  svc(reserve(2,other),/wallet_busy/);
  svc(cancel,/release_requires_review/);
  await race('verified resolution conflict',finish('SUCCEEDED'),finish('FAILED'),{error:/terminal_payout/});
  assert.equal(svc(finish('SUCCEEDED')),'SUCCEEDED');
  ledger('SUCCEEDED');
  assert.equal(sql('select fee_paid_msats from payout_attempts;'),'1234');
  assert.equal(JSON.parse(svc(reserve(2))).status,'amount');
  clear();
  svc(reserve());
  const [,replacement]=await race('lost claim transaction',claim('c'),claim(),{end:'disconnect'});
  assert.ok(JSON.parse(replacement).dispatch_id);
  ledger('SENDING');
  await race('duplicate failure',finish('FAILED'),finish('FAILED'));
  ledger('FAILED');
  svc(finish('SUCCEEDED'),/terminal_payout/);
  assert.ok(JSON.parse(svc(reserve(2))).reservation_id);
  clear();
  for(const [name,rpc] of [
    ['confirmation','select confirm_eligible_shopping_rewards();'],
    ['sync',`select sync_coupang_rewards('${member}','[]'::jsonb,100000000,clock_timestamp(),'upbit');`]
  ]) {
    await race(name+' first',rpc,reserve());
    ledger('RESERVED',false);
    await race(name+' second',claim(),rpc);
    ledger('SENDING');
    clear();
  }
  console.log('PASS reservation, execution, rollback, disconnect, reconciliation, balances and reward lock checks');
}
(async()=>{
  console.log('Docker',docker(['version','--format','{{.Server.Version}}']));
  container=docker(['run','--pull=never','--rm','-d','--network','none','-e','POSTGRES_DB='+db,
    '-e','POSTGRES_HOST_AUTH_METHOD=trust','postgres:17']);
  assert.match(container,/^[a-f0-9]{64}$/);
  try {
    assert.match(docker(['inspect','--format','{{.HostConfig.NetworkMode}} {{json .HostConfig.PortBindings}}',container]),/^none (null|\{\})$/);
    await poll(()=>{try{return sql('select not pg_is_in_recovery() and pg_postmaster_start_time() is not null;')==='t'
      && docker(['exec',container,'pg_isready','-h','127.0.0.1','-U','postgres','-d',db]);}catch{return false;}});
    const version=sql('show server_version;');
    assert.match(version,/^17\./);
    console.log('PostgreSQL',version);
    await verify();
  } finally {
    docker(['stop','-t','3',container]);
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
