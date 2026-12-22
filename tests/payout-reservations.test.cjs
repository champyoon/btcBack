const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const read = file => fs.readFileSync(path.join(__dirname, '../supabase', file), 'utf8');
const migration = read('migrations/202612060001_payout_reservations.sql');
const a='11111111-1111-4111-8111-111111111111', b='22222222-2222-4222-8222-222222222222';
const unapproved='33333333-3333-4333-8333-333333333333';
const key = n => `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12,'0')}`;

describe('payout reservations: actual SQL in isolated PGlite', { concurrency:false }, () => {
  let db, originalSync, originalConfirmation;
  const snapshot = async () => (await db.query('select * from rewards order by id')).rows;
  const definitions = async name => (await db.query(`select pg_get_functiondef(oid) d from pg_proc
    where pronamespace='public'::regnamespace and proname=$1`, [name])).rows[0].d;
  const owner = (sql, params=[]) => db.query(sql,params);
  async function call(sql,params=[],user=a,role='authenticated') {
    await db.exec(`begin;set local role ${role};`);
    try {
      await db.query("select set_config('request.jwt.claim.sub',$1,true)",[user]);
      const result=await db.query(sql,params);
      await db.exec('commit'); return result.rows;
    } catch(error) { await db.exec('rollback'); throw error; }
  }
  const balance = async (user=a) => (await call('select public.get_payout_balance() r',[],user))[0].r;
  const reserve = async (amount,n=1,address='tester@wallet.example',user=a) =>
    (await call('select public.reserve_payout($1,$2,$3) r',[amount,address,key(n)],user))[0].r;
  async function reward(amount=1000,status='CONFIRMED',user=a,created='2026-01-01T00:00:00Z') {
    return (await owner(`insert into rewards(user_id,source_type,merchant,source_txn_key,amount_sats,status,
      created_at,confirmed_at,confirm_eligible_at) values($1,'SHOPPING','COUPANG',gen_random_uuid()::text,$2,$3,$4,
      case when $3='CONFIRMED' then $4::timestamptz else null end,now()-interval '1 day') returning id`,
    [user,amount,status,created])).rows[0].id;
  }
  before(async()=>{
    db=new PGlite();
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
      create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth to anon,authenticated,service_role;`);
    await db.exec(read('admin_access.sql'));
    await db.exec(read('migrations/202609090001_membership_identity.sql'));
    await db.exec(`alter table profiles add column coupang_sub_id text;
      create table rewards(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),
        source_type text not null,merchant text,source_txn_key text not null unique,
        purchase_amount numeric,purchase_currency text,amount_sats bigint not null check(amount_sats>=0),
        status text not null check(status in ('PENDING','CONFIRMED','CANCELLED')),
        confirm_eligible_at timestamptz,confirmed_at timestamptz,
        created_at timestamptz not null default now(),updated_at timestamptz not null default now());
      alter table rewards enable row level security;
      grant select on rewards to authenticated;
      create policy self_rewards on rewards for select to authenticated using(user_id=auth.uid());`);
    await db.exec(read('migrations/202610050001_coupang_reward_sync.sql'));
    await db.exec(read('migrations/202610210001_coupang_reward_live_rate.sql'));
    await db.exec(read('migrations/202611110001_confirm_eligible_shopping_rewards.sql'));
    for(const id of [a,b,unapproved]) await owner('insert into auth.users values($1,$2,now())',[id,`${id}@example.test`]);
    await owner("update profiles set member_status='APPROVED' where id in ($1,$2)",[a,b]);
    originalSync=await definitions('sync_coupang_rewards');
    originalConfirmation=await definitions('confirm_eligible_shopping_rewards');
    await reward(); const original=await snapshot();
    await db.exec(migration);
    assert.deepEqual(await snapshot(),original);
    assert.equal((await owner('select reservations_enabled from payout_policy')).rows[0].reservations_enabled,false);
    await assert.rejects(reserve(1000),/payout_reservations_disabled/);
  });
  beforeEach(async()=>{
    await db.exec(`reset role;delete from payout_attempts;delete from payout_allocations;delete from payouts;
      delete from rewards;delete from shopping_reward_confirmation_runs;
      update payout_policy set reservations_enabled=true,history_reviewed_at=now(),minimum_sats=1000,
        max_active_requests=3,max_requests_per_24h=10;`);
  });
  after(async()=>{await db?.close();});

  it('only positive CONFIRMED funds; PENDING displayed and CANCELLED excluded',async()=>{
    await reward(1000);await reward(500,'PENDING');await reward(300,'CANCELLED');await reward(0);
    assert.deepEqual(await balance(),{available_sats:'1000',pending_sats:'500',reserved_sats:'0',paid_sats:'0',reservations_enabled:true,minimum_sats:'1000'});
    await assert.rejects(reserve(1500),/insufficient_balance/);
  });
  it('PENDING/CANCELLED alone cannot fund a reservation',async()=>{
    await reward(2000,'PENDING');await reward(2000,'CANCELLED');
    await assert.rejects(reserve(1000),/insufficient_balance/);
  });
  it('partial 300 of 1000, then another partial allocation without modifying rewards',async()=>{
    await owner('update payout_policy set minimum_sats=100');
    const id=await reward();const original=await snapshot();
    await reserve(300);await reserve(200,2);
    assert.equal((await balance()).available_sats,'500');
    assert.equal((await owner('select count(*)::int n,sum(allocated_sats)::text s from payout_allocations where reward_id=$1',[id])).rows[0].s,'500');
    assert.deepEqual(await snapshot(),original);
  });
  it('multiple rewards use stable oldest-confirmed order and deny overdraft',async()=>{
    const first=await reward(600);const second=await reward(700,'CONFIRMED',a,'2026-02-01T00:00:00Z');
    const payout=await reserve(1000);
    const allocations=(await owner('select reward_id,allocated_sats::text s from payout_allocations where payout_id=$1',[payout.payout_id])).rows;
    assert.equal(allocations.find(r=>r.reward_id===first).s,'600');
    assert.equal(allocations.find(r=>r.reward_id===second).s,'400');
    await assert.rejects(reserve(1000,2),/insufficient_balance/);
  });
  it('repeated key is idempotent; changed amount/address rejected; local-part case retained',async()=>{
    await reward(4000);const first=await reserve(1000,1,'Tester@Wallet.Example');
    assert.deepEqual(await reserve(1000,1,' Tester@wallet.example '),first);
    await assert.rejects(reserve(1100,1,'Tester@wallet.example'),/idempotency_conflict/);
    await assert.rejects(reserve(1000,1,'tester@wallet.example'),/idempotency_conflict/);
    assert.equal((await owner('select count(*)::int n from payouts')).rows[0].n,1);
  });
  it('queued request burst cannot over-reserve; SQL uses the existing shared lock',async()=>{
    await reward(1000);await db.exec('set role authenticated');
    await owner("select set_config('request.jwt.claim.sub',$1,false)",[a]);
    try {
      const results=await Promise.allSettled(Array.from({length:6},(_,i)=>owner(
        'select public.reserve_payout($1,$2,$3)',[1000,'tester@wallet.example',key(i+1)])));
      assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    } finally {await db.exec('reset role');}
    assert.equal((await balance()).available_sats,'0');
    assert.match(migration,/pg_advisory_xact_lock\(20261005,1\)/);
    // PGlite serializes one connection. This is not a real multi-session test.
  });
  it('ownership, missing JWT/profile, APPROVED and anonymous-user checks fail closed',async()=>{
    await reward(2000,'CONFIRMED',b);
    await assert.rejects(reserve(1000),/insufficient_balance/);
    await assert.rejects(reserve(1000,1,'tester@wallet.example',unapproved),/not_approved/);
    await assert.rejects(balance(''),/authentication_required/);
    await assert.rejects(balance(key(999)),/not_approved/);
    await owner("select set_config('request.jwt.claims','{\"is_anonymous\":true}',false)");
    try{await assert.rejects(balance(),/authentication_required/);}finally{await owner("select set_config('request.jwt.claims','{}',false)");}
    await assert.rejects(call('select public.get_payout_balance()',[],a,'anon'),/permission denied/);
  });
  it('RLS and column ACL hide other users and sensitive fields; no direct state/policy writes',async()=>{
    await reward(2000);await reward(2000,'CONFIRMED',b);const p=await reserve(1000);
    await reserve(1000,1,'tester@wallet.example',b);
    assert.equal((await call('select id,status from payouts')).length,1);
    for(const sql of ['select invoice from payouts','select lightning_address from payouts','select * from payout_attempts',
      'select * from payout_allocations',"update payouts set status='SUCCEEDED'",'delete from payouts',
      'update payout_policy set minimum_sats=1',`select public.cancel_reserved_payout('${p.payout_id}')`,
      `select public.payout_balance_for_user('${b}')`]) await assert.rejects(call(sql),/permission denied/);
    await assert.rejects(call("update payouts set status='SUCCEEDED'",[],a,'service_role'),/permission denied/);
  });
  it('server cancellation only releases unsent RESERVED with no invoice/hash/attempt; repeat safe',async()=>{
    await reward(2000);const p=await reserve(1000);
    const cancel=()=>call('select public.cancel_reserved_payout($1) r',[p.payout_id],a,'service_role');
    assert.equal((await balance()).available_sats,'1000');
    await cancel();await cancel();assert.equal((await balance()).available_sats,'2000');
    assert.equal((await reserve(1000)).status,'CANCELLED');
    const q=await reserve(1000,2);
    await owner("insert into payout_attempts(payout_id,status) values($1,'PREPARED')",[q.payout_id]);
    await assert.rejects(call('select public.cancel_reserved_payout($1)',[q.payout_id],a,'service_role'),/requires_review/);
  });
  it('future FAILED/CANCELLED release; SENDING/UNKNOWN hold; SUCCEEDED permanently consumes',async()=>{
    await reward(5000);const p=await reserve(1000);
    // Privileged fixture only: there is no payment finalizer API in Phase 1.
    for(const state of ['SENDING','UNKNOWN','SUCCEEDED','FAILED','CANCELLED']) {
      await owner("update payouts set status=$1,completed_at=case when $1 in ('SUCCEEDED','FAILED','CANCELLED') then now() else null end where id=$2",[state,p.payout_id]);
      const result=await balance();
      assert.equal(result.available_sats,['FAILED','CANCELLED'].includes(state)?'5000':'4000');
      assert.equal(result.reserved_sats,['SENDING','UNKNOWN'].includes(state)?'1000':'0');
      assert.equal(result.paid_sats,state==='SUCCEEDED'?'1000':'0');
      if(['SENDING','UNKNOWN','SUCCEEDED','FAILED'].includes(state))
        await assert.rejects(call('select public.cancel_reserved_payout($1)',[p.payout_id],a,'service_role'),/requires_review/);
    }
  });
  it('reservation mid-insert failure rolls back payout and all allocations',async()=>{
    await reward(600);const second=await reward(600,'CONFIRMED',a,'2026-02-01T00:00:00Z');
    await db.exec(`create function reject_test_allocation() returns trigger language plpgsql as $$begin
      if new.reward_id='${second}' then raise exception 'test allocation failure';end if;return new;end;$$;
      create trigger reject_test before insert on payout_allocations for each row execute function reject_test_allocation();`);
    try {
      await assert.rejects(reserve(1000),/test allocation failure/);
      assert.equal((await owner('select count(*)::int n from payouts')).rows[0].n,0);
      assert.equal((await owner('select count(*)::int n from payout_allocations')).rows[0].n,0);
      assert.equal((await balance()).available_sats,'1200');
    } finally {await db.exec('drop trigger reject_test on payout_allocations;drop function reject_test_allocation()');}
  });
  it('changed reward or inconsistent allocation blocks balance and further reservations',async()=>{
    const r=await reward(2000);await reserve(1000);
    await owner('update rewards set amount_sats=900 where id=$1',[r]);
    await assert.rejects(balance(),/ledger_inconsistent/);await assert.rejects(reserve(1000,2),/ledger_inconsistent/);
    await owner("update rewards set amount_sats=2000,status='CANCELLED' where id=$1",[r]);
    await assert.rejects(balance(),/ledger_inconsistent/);
  });
  it('minimum, malformed inputs, active/rolling limits and disabled-policy replay',async()=>{
    await reward(10000);
    await assert.rejects(reserve(300),/below_minimum/);
    for(const address of ['lnbc123','a@localhost','a@https://example.com','a@host..example','a@-host.example','a@wallet.example\nsecret'])
      await assert.rejects(reserve(1000,1,address),/invalid_address/);
    await assert.rejects(reserve(0),/invalid_request/);
    const first=await reserve(1000);await reserve(1000,2);await reserve(1000,3);
    await assert.rejects(reserve(1000,4),/rate_limited/);
    await owner('update payout_policy set reservations_enabled=false');
    assert.deepEqual(await reserve(1000),first);await assert.rejects(reserve(1000,4),/disabled/);
    await owner('update payout_policy set reservations_enabled=true,max_requests_per_24h=3,max_active_requests=10');
    await assert.rejects(reserve(1000,4),/rate_limited/);
  });
  it('Sync and confirmation unchanged; independent of held cancellation migration',async()=>{
    assert.equal(await definitions('sync_coupang_rewards'),originalSync);
    assert.equal(await definitions('confirm_eligible_shopping_rewards'),originalConfirmation);
    assert.equal((await owner("select to_regclass('public.coupang_cancellation_inbox') r")).rows[0].r,null);
    await reward(1500,'PENDING');assert.equal((await balance()).pending_sats,'1500');
    await owner('select public.confirm_eligible_shopping_rewards()');
    assert.equal((await balance()).available_sats,'1500');await reserve(1000);
    await owner('select public.confirm_eligible_shopping_rewards()');assert.equal((await balance()).available_sats,'500');
  });
  it('exact totals above JS safe integer remain decimal strings',async()=>{
    await reward('9007199254740993');
    assert.equal((await balance()).available_sats,'9007199254740993');
    await reserve('9007199254740992');assert.equal((await balance()).available_sats,'1');
  });
  it('role privileges cover every ledger table and every RPC',async()=>{
    await reward(2000);await reserve(1000);
    for(const role of ['anon','authenticated','service_role']) {
      for(const table of ['payouts','payout_allocations','payout_attempts','payout_policy']) {
        for(const privilege of ['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) {
          assert.equal((await owner('select has_table_privilege($1,$2,$3) ok',[role,table,privilege])).rows[0].ok,false);
        }
        if(role==='service_role') await call(`select * from ${table}`,[],a,role);
        else if(table!=='payouts'||role==='anon')
          await assert.rejects(call(`select * from ${table}`,[],a,role),/permission denied/);
      }
      for(const [fn,allowed] of [
        ['payout_member()',false],['payout_balance_for_user(uuid)',false],
        ['get_payout_balance()',role==='authenticated'],
        ['reserve_payout(bigint,text,uuid)',role==='authenticated'],
        ['cancel_reserved_payout(uuid)',role==='service_role']]) {
        assert.equal((await owner("select has_function_privilege($1,$2,'EXECUTE') ok",[role,fn])).rows[0].ok,allowed);
      }
    }
  });
  it('mixed states preserve allocation totals and balance conservation',async()=>{
    await reward(10000);await owner('update payout_policy set max_active_requests=10');
    const ids=[];
    for(let i=1;i<=6;i++) ids.push((await reserve(1000,i)).payout_id);
    const states=['RESERVED','FAILED','CANCELLED','UNKNOWN','SENDING','SUCCEEDED'];
    for(let i=0;i<states.length;i++) await owner(`update payouts set status=$1,
      completed_at=case when $1 in ('FAILED','CANCELLED','SUCCEEDED') then now() else null end where id=$2`,[states[i],ids[i]]);
    const result=await balance();
    assert.equal(result.available_sats,'6000');assert.equal(result.reserved_sats,'3000');assert.equal(result.paid_sats,'1000');
    assert.equal(BigInt(result.available_sats)+BigInt(result.reserved_sats)+BigInt(result.paid_sats),10000n);
    assert.equal((await owner(`select count(*)::int n from payouts p where amount_sats<>
      (select sum(allocated_sats) from payout_allocations where payout_id=p.id)`)).rows[0].n,0);
    await owner('update payout_allocations set allocated_sats=999 where payout_id=$1',[ids[1]]);
    await assert.rejects(balance(),/ledger_inconsistent/);
  });
});
