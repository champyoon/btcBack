const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const read = file => fs.readFileSync(path.join(__dirname,'../supabase',file),'utf8');
const migration = read('migrations/202611110001_confirm_eligible_shopping_rewards.sql');
const cron = read('operations/register_shopping_reward_confirmation_cron.sql');

describe('independent shopping reward confirmation', { concurrency:false }, () => {
  let db, originalSync;
  const member = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const rows = async () => (await db.query('select * from rewards order by source_txn_key')).rows;
  async function seed(key, changes={}) {
    const base = (await db.query(`select now()-interval '70 days' as created_at,
      now()-interval '10 days' as confirm_eligible_at`)).rows[0];
    const values = {user_id:member,source_type:'SHOPPING',merchant:'COUPANG',source_txn_key:`COUPANG:${key}`,
      purchase_amount:10000,purchase_currency:'KRW',amount_sats:100,status:'PENDING',
      btc_krw_rate:'150000000.00',btc_rate_source:'upbit',btc_rate_at:base.created_at,...base,...changes};
    const keys=Object.keys(values);
    await db.query(`insert into rewards(${keys.join(',')}) values(${keys.map((_,i)=>'$'+(i+1)).join(',')})`,Object.values(values));
  }
  async function run() {
    return (await db.query('select public.confirm_eligible_shopping_rewards() as result')).rows[0].result;
  }
  before(async () => {
    db=new PGlite();
    // Repository-compatible isolated fixture. PAID is a future-state simulation,
    // not evidence of the production enum. No credentials or provider requests.
    await db.exec(`create role anon;create role authenticated;create role service_role;
      create table profiles(id uuid primary key,coupang_sub_id text);
      create table admin_users(user_id uuid primary key);
      create type reward_status as enum ('PENDING','CONFIRMED','CANCELLED','PAID');
      create table rewards(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),
        source_type text not null,merchant text,source_txn_key text not null unique,
        purchase_amount numeric,purchase_currency text,amount_sats bigint not null check(amount_sats>=0),
        status reward_status not null,confirm_eligible_at timestamptz,confirmed_at timestamptz,
        created_at timestamptz not null default now(),updated_at timestamptz not null default now());
      alter table rewards enable row level security;
      insert into profiles values('${member}','test_channel');`);
    await db.exec(read('migrations/202610050001_coupang_reward_sync.sql'));
    await db.exec(read('migrations/202610210001_coupang_reward_live_rate.sql'));
    originalSync=(await db.query("select pg_get_functiondef('public.sync_coupang_rewards(uuid,jsonb,numeric,timestamptz,text)'::regprocedure) f")).rows[0].f;
    await seed('install'); const initial=await rows();
    await db.exec(migration);
    assert.deepEqual(await rows(),initial,'Installation must not confirm existing rewards');
    assert.equal((await db.query('select count(*)::int n from shopping_reward_confirmation_runs')).rows[0].n,0);
  });
  beforeEach(async()=>{ await db.exec('delete from rewards;delete from shopping_reward_confirmation_runs'); });
  after(async()=>{ await db?.close(); });

  it('C01 overdue pending is confirmed with aggregate result',async()=>{
    await seed('1'); const result=await run(); const [r]=await rows();
    assert.equal(r.status,'CONFIRMED'); assert(r.confirmed_at instanceof Date);
    assert.equal(result.success,true); assert.equal(result.confirmed_count,1); assert.equal(result.confirmed_sats,'100');
    assert.equal(new Date(result.executed_at).getTime(),r.confirmed_at.getTime());
  });
  it('C02 future eligibility remains pending',async()=>{
    await seed('2',{confirm_eligible_at:new Date(Date.now()+86400000)}); const initial=await rows();
    assert.equal((await run()).confirmed_count,0); assert.deepEqual(await rows(),initial);
  });
  it('C03 exact stored eligibility boundary uses transaction NOW, not a new 60-day calculation',async()=>{
    await db.exec('begin');
    try {
      await seed('3'); await db.exec('update rewards set confirm_eligible_at=now()');
      assert.equal((await run()).confirmed_count,1);
      assert.equal((await db.query('select confirmed_at=confirm_eligible_at same from rewards')).rows[0].same,true);
      await db.exec('commit');
    } catch(e){await db.exec('rollback');throw e;}
  });
  for(const [id,status] of [['C04','CANCELLED'],['C05','CONFIRMED'],['C06','PAID']]) {
    it(`${id} ${status} is unchanged`,async()=>{
      await seed(id,{status,confirmed_at:new Date('2026-01-01T00:00:00Z')}); const initial=await rows();
      assert.equal((await run()).confirmed_count,0); assert.deepEqual(await rows(),initial);
    });
  }
  it('C07 attendance and non-Coupang rewards are excluded',async()=>{
    await seed('attendance',{source_type:'ATTENDANCE',merchant:null});
    await seed('other',{merchant:'TRIP'}); const initial=await rows();
    assert.equal((await run()).confirmed_count,0); assert.deepEqual(await rows(),initial);
  });
  it('C08 only status/confirmed_at change; sats, quote, ownership, updated_at and history are preserved',async()=>{
    await seed('8'); const [initial]=await rows();
    await db.query(`insert into rewards_history(reward_id,event_key,event_type,event_date,product_id,gmv,commission,amount_sats)
      values($1,'test-history','PURCHASE','2026-01-01','123',10000,300,100)`,[initial.id]);
    const history=(await db.query('select * from rewards_history')).rows;
    await run(); const [actual]=await rows();
    assert.deepEqual({...actual,status:initial.status,confirmed_at:initial.confirmed_at},initial);
    assert.deepEqual((await db.query('select * from rewards_history')).rows,history);
  });
  it('C09 repeat call does not re-confirm or overwrite confirmed_at',async()=>{
    await seed('9'); await run(); const initial=await rows();
    assert.equal((await run()).confirmed_count,0); assert.deepEqual(await rows(),initial);
  });
  it('C10 zero targets is a successful recorded run',async()=>{
    const r=await run(); assert.equal(r.confirmed_count,0); assert.equal(r.confirmed_sats,'0');
    assert.equal((await db.query('select count(*)::int n from shopping_reward_confirmation_runs')).rows[0].n,1);
  });
  it('C11 invalid dates, zero sats, inconsistent status are diagnosed without modification',async()=>{
    for(const [key,changes] of [ ['zero',{amount_sats:0}],['missing',{confirm_eligible_at:null}],
      ['infinite',{confirm_eligible_at:'infinity'}],['backwards',{confirm_eligible_at:new Date('2000-01-01')}],
      ['already',{confirmed_at:new Date()}],['full',{cancellation_status:'FULL'}] ]) await seed(key,changes);
    const initial=await rows(); const r=await run();
    assert.equal(r.invalid_pending_count,6);assert.equal(r.confirmed_count,0);assert.deepEqual(await rows(),initial);
  });
  it('C12 multiple rewards produce exact totals without JS precision loss',async()=>{
    await seed('12a',{amount_sats:'9007199254740993'});await seed('12b',{amount_sats:7});
    const r=await run();assert.equal(r.confirmed_count,2);assert.equal(r.confirmed_sats,'9007199254741000');
  });
  it('C13 queued overlapping calls are idempotent; actual RPC shares the sync advisory lock',async()=>{
    await seed('13'); const results=await Promise.all(Array.from({length:5},run));
    assert.equal(results.reduce((s,r)=>s+r.confirmed_count,0),1);
    assert.equal((await rows())[0].status,'CONFIRMED');
    assert.match(migration,/pg_advisory_xact_lock\(20261005,1\)/);
    assert.match(originalSync,/pg_advisory_xact_lock\(20261005,1\)/);
    // PGlite serializes a single connection: not a multi-connection lock contention test.
  });
  it('C14 cancellation-safety migration absent; existing Sync definition untouched',async()=>{
    assert.equal((await db.query("select to_regclass('public.coupang_cancellation_inbox') f")).rows[0].f,null);
    assert.equal((await db.query("select count(*)::int n from information_schema.columns where table_name='rewards' and column_name='cancellation_sats_adjustment'")).rows[0].n,0);
    assert.equal((await db.query("select pg_get_functiondef('public.sync_coupang_rewards(uuid,jsonb,numeric,timestamptz,text)'::regprocedure) f")).rows[0].f,originalSync);
    await seed('14');assert.equal((await run()).confirmed_count,1);
  });
  it('ordinary roles cannot execute or read logs; server can execute',async()=>{
    for(const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(run(),{code:'42501'});
        await assert.rejects(db.query('select * from shopping_reward_confirmation_runs'),{code:'42501'});
      } finally {await db.exec('reset role');}
    }
    await seed('acl');await db.exec('set role service_role');
    try{assert.equal((await run()).confirmed_count,1);}finally{await db.exec('reset role');}
  });
  it('failure writing run log rolls back all reward updates',async()=>{
    await seed('rollback'); const initial=await rows();
    await db.exec(`create function reject_confirmation_log() returns trigger language plpgsql as $$ begin raise exception 'test failure'; end $$;
      create trigger reject_log before insert on shopping_reward_confirmation_runs for each row execute function reject_confirmation_log()`);
    try{await assert.rejects(run(),/test failure/);assert.deepEqual(await rows(),initial);}
    finally{await db.exec('drop trigger reject_log on shopping_reward_confirmation_runs;drop function reject_confirmation_log()');}
  });
  it('installation collision fails without rewriting existing objects/data',async()=>{
    await seed('collision');const initial=await rows();
    await assert.rejects(db.exec(migration),/already exist/);await db.exec('rollback');
    assert.deepEqual(await rows(),initial);
  });
  it('cron registration is inactive, repeat-safe, UTC guarded and does not alter other jobs',async()=>{
    // SQL stubs only. No pg_cron scheduler/worker exists in PGlite.
    await db.exec(`create schema cron;
      create table cron.job(jobid bigserial primary key,jobname text unique,schedule text,command text,
        username text default current_user,database text default current_database(),active boolean default true);
      create function cron.schedule(text,text,text) returns bigint language sql as $$
        insert into cron.job(jobname,schedule,command) values($1,$2,$3) returning jobid $$;
      create function cron.alter_job(job_id bigint,active boolean) returns void language sql as $$
        update cron.job set active=$2 where jobid=$1 $$;
      insert into cron.job(jobname,schedule,command) values('existing-daily','0 9 * * *','select 1;')`);
    await seed('cron');const initial=await rows();
    await db.exec("set cron.timezone='Asia/Seoul'");await assert.rejects(db.exec(cron),/must be UTC/);
    await db.exec("rollback;set cron.timezone='GMT'");
    await db.exec(cron);await db.exec(cron);
    const jobs=(await db.query('select jobname,schedule,command,active from cron.job order by jobid')).rows;
    assert.equal(jobs.length,2);assert.deepEqual(jobs[0],{jobname:'existing-daily',schedule:'0 9 * * *',command:'select 1;',active:true});
    assert.equal(jobs[1].active,false);assert.equal(jobs[1].schedule,'30 9 * * *');
    assert.equal(jobs[1].command,'select public.confirm_eligible_shopping_rewards();');assert.deepEqual(await rows(),initial);
    await db.exec("update cron.job set active=true where jobname='btcback-confirm-eligible-shopping-rewards'");
    await db.exec(cron);assert.equal((await db.query('select active from cron.job where jobid=2')).rows[0].active,true);
    await db.exec("update cron.job set command='select 2;' where jobid=2");
    await assert.rejects(db.exec(cron),/differs/);await db.exec('rollback');
    assert.equal((await db.query('select command from cron.job where jobid=2')).rows[0].command,'select 2;');
  });
});
