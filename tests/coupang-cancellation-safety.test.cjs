const { describe, it, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

// Safety specifications against the deployed-history migrations plus the local safety migration.
// In-memory database only. No Supabase client, credentials or network calls.
describe('Coupang cancellation safety T01-T10', { concurrency: false }, () => {
  const admin = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const member = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let db, normalize;
  const range = { startDate: '20261005', endDate: '20261010' };
  function event(type, commission, gmv, overrides = {}) {
    return normalize([{
      orderId: '990000001', productId: '990001', subId: 'test_channel',
      date: type === 'PURCHASE' ? '20261005' : '20261006',
      commission, gmv, ...overrides,
    }], type, range, new Date());
  }
  async function sync(events, rate = 90000000) {
    await db.exec('begin; set local role service_role');
    try {
      const result = await db.query('select public.sync_coupang_rewards($1,$2,$3,$4,$5) result',
        [admin, JSON.stringify(events), rate, new Date().toISOString(), 'upbit']);
      await db.exec('commit');
      return result.rows[0].result;
    } catch (error) { await db.exec('rollback'); throw error; }
  }
  const snapshot = async () => ({
    rewards: (await db.query('select * from rewards order by source_txn_key')).rows,
    history: (await db.query('select * from rewards_history order by event_key')).rows,
  });
  const inbox = async () => (await db.query('select * from coupang_cancellation_inbox order by event_key')).rows;
  const effective = async () => {
    const s = await snapshot();
    return s.history.reduce((sum,h)=>sum+Number(h.amount_sats),0) + Number(s.rewards[0].cancellation_sats_adjustment);
  };
  const reward = async () => (await snapshot()).rewards[0];
  const cancels = async () => (await snapshot()).history.filter(h => h.event_type === 'CANCEL');
  before(async () => {
    ({ normalize } = await import('../supabase/functions/coupang-reward-sync/handler.mjs'));
    db = new PGlite();
    // PAID is an explicit hypothetical extension for T08, not a live-schema claim.
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create table profiles(id uuid primary key,coupang_sub_id text);
      create table admin_users(user_id uuid primary key);
      create type reward_status as enum ('PENDING','CONFIRMED','CANCELLED','PAID');
      create table rewards(id uuid primary key default gen_random_uuid(),user_id uuid not null references profiles(id),
        source_type text not null,merchant text,source_txn_key text not null unique,
        purchase_amount numeric,purchase_currency text,amount_sats bigint not null check(amount_sats>=0),
        status reward_status not null,confirm_eligible_at timestamptz,confirmed_at timestamptz,
        created_at timestamptz not null default now(),updated_at timestamptz not null default now());
      alter table rewards enable row level security;
      insert into admin_users values('${admin}');
      insert into profiles values('${member}','test_channel');`);
    for (const file of ['202610050001_coupang_reward_sync.sql','202610210001_coupang_reward_live_rate.sql','202611090001_coupang_cancellation_safety.sql']) {
      await db.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations',file),'utf8'));
    }
  });
  beforeEach(async () => {
    await db.exec('delete from coupang_cancellation_inbox; delete from rewards_history; delete from rewards;');
  });
  after(async () => { await db?.close(); });

  it('T01 normal purchase: pending, stored rate and 60-day KST eligibility', async () => {
    const result = await sync(event('PURCHASE',1000,10000));
    const r = await reward();
    assert.equal(result.created_rewards,1);
    assert.equal(r.status,'PENDING'); assert.equal(Number(r.amount_sats),1000);
    assert.equal(Number(r.btc_krw_rate),90000000); assert.equal(r.btc_rate_source,'upbit');
    assert(r.btc_rate_at instanceof Date); assert.equal(r.confirmed_at,null);
    assert.equal(r.confirm_eligible_at.toISOString(),'2026-12-03T15:00:00.000Z');
    assert.equal((await snapshot()).history.length,1);
  });
  it('T02 full cancellation: zero projection and a signed cancellation history', async () => {
    await sync(event('PURCHASE',1000,10000));
    await sync(event('CANCEL',-1000,-10000));
    const r = await reward();
    assert.equal(Number(r.amount_sats),0); assert.equal(Number(r.purchase_amount),0);
    assert.equal(r.status,'CANCELLED'); assert.equal(r.cancellation_status,'FULL');
    assert.equal((await cancels()).length,1); assert.equal(Number((await cancels())[0].amount_sats),-1000);
  });
  it('T03 partial cancellation: 1000 - 400 = 600 using the original rate', async () => {
    await sync(event('PURCHASE',1000,10000)); const original = await reward();
    await sync(event('CANCEL',-400,-4000),180000000);
    const r = await reward();
    assert.equal(Number(r.amount_sats),600); assert.equal(Number(r.purchase_amount),6000);
    assert.equal(r.status,'PENDING'); assert.equal(r.cancellation_status,'PARTIAL');
    for (const key of ['btc_krw_rate','btc_rate_at','btc_rate_source']) assert.deepEqual(r[key],original[key]);
    assert.equal(Number((await cancels())[0].amount_sats),-400);
  });
  it('T04 identical cancellation replay: no duplicate history or deduction', async () => {
    await sync(event('PURCHASE',1000,10000));
    const cancel = event('CANCEL',-400,-4000); await sync(cancel);
    const original = await snapshot(), result = await sync(cancel);
    assert.equal(result.inserted_events,0); assert.equal(result.duplicate_events,1);
    assert.equal(result.updated_rewards,0); assert.deepEqual(await snapshot(),original);
  });
  it('T05 split cancellations: history must reconcile to zero after full refund', async () => {
    await sync(event('PURCHASE',3,300),100000000);
    for (const date of ['20261006','20261007','20261008']) {
      await sync(event('CANCEL',-1,-100,{date}),100000000);
      const r = await reward();
      assert.equal(Number(r.purchase_amount),300-100*(Number(date.slice(-2))-5));
      assert.equal(r.status,date === '20261008' ? 'CANCELLED' : 'PENDING');
      assert.equal(r.cancellation_status,date === '20261008' ? 'FULL' : 'PARTIAL');
      assert.equal(Number(r.amount_sats),Math.floor((8-Number(date.slice(-2)))*0.9));
      assert.equal(await effective(),Number(r.amount_sats));
    }
    assert.equal((await cancels()).length,3);
    const net = (await snapshot()).history.reduce((sum,h)=>sum+Number(h.amount_sats),0);
    assert.equal(net,2,'Original event sats must not be rewritten');
    assert.equal(Number((await reward()).cancellation_sats_adjustment),-2);
    assert.equal(await effective(),0);
  });
  it('T06 cancellation before purchase: later purchase must not lose the earlier cancellation', async () => {
    const skipped = await sync(event('CANCEL',-1000,-10000));
    assert.equal(skipped.skipped[0].reason,'purchase_missing');
    assert.deepEqual(await snapshot(),{ rewards:[],history:[] });
    assert.equal((await inbox()).length,1);
    assert.equal((await inbox())[0].resolved_at,null);
    await sync(event('CANCEL',-1000,-10000));
    assert.equal((await inbox()).length,1);
    await sync(event('PURCHASE',1000,10000));
    assert.equal((await cancels()).length,1);
    assert.equal(Number((await reward()).amount_sats),0);
    assert.equal((await reward()).status,'CANCELLED');
    assert((await inbox())[0].resolved_at instanceof Date);
  });
  it('T07 new cancellation after CONFIRMED: cancellation evidence must not be discarded', async () => {
    await sync(event('PURCHASE',1000,10000));
    await db.exec("update rewards set status='CONFIRMED',confirmed_at=now()");
    const original = await reward();
    const result = await sync(event('CANCEL',-400,-4000));
    assert.equal(result.inserted_events,1);
    assert.equal((await reward()).status,'CONFIRMED');
    assert.equal(Number((await reward()).amount_sats),600);
    assert.deepEqual((await reward()).confirmed_at,original.confirmed_at);
    assert.equal((await cancels()).length,1);
  });
  it('T08 hypothetical PAID state: cancellation must not restore pending reward eligibility', async () => {
    await sync(event('PURCHASE',1000,10000));
    await db.exec("update rewards set status='PAID',confirmed_at=now()");
    const original = await reward();
    await sync(event('CANCEL',-400,-4000));
    const r = await reward();
    assert.equal(Number(r.amount_sats),1000); assert.equal(r.cancellation_status,'PARTIAL');
    assert.equal(Number(r.paid_cancellation_loss_sats),400); assert.equal(await effective(),600);
    assert.deepEqual(r.confirmed_at,original.confirmed_at); assert.equal((await cancels()).length,1);
    assert.equal(r.status,'PAID');
  });
  it('T09 repeated purchase/cancel batches: idempotent including after full cancellation', async () => {
    const batch = [...event('PURCHASE',1000,10000),...event('CANCEL',-400,-4000)];
    await sync(batch); const original = await snapshot();
    for (let i=0;i<3;i++) { await sync(batch,180000000); assert.deepEqual(await snapshot(),original); }
    await sync(event('CANCEL',-600,-6000,{date:'20261007'}));
    const full = await snapshot();
    await sync(batch); assert.deepEqual(await snapshot(),full); assert.equal((await reward()).status,'CANCELLED');
  });
  it('T10 invalid cancellation in a batch: earlier updates and inserts roll back', async () => {
    await sync(event('PURCHASE',1000,10000)); const original = await snapshot();
    const evidence = await inbox();
    // First order receives a valid cancellation. Second order is created, then fails net-sats validation.
    const bad = {orderId:'990000002',productId:'990002'};
    await assert.rejects(sync([
      ...event('CANCEL',-400,-4000),
      ...event('PURCHASE',100,10000,bad),...event('CANCEL',-200,-1000,bad),
    ]),/Negative remaining reward/);
    assert.deepEqual(await snapshot(),original);
    assert.deepEqual(await inbox(),evidence);
  });
  for (const status of ['CONFIRMED','PAID']) {
    it(`${status}: partial then full cancellation preserves confirmation and replay safety`, async () => {
      await sync(event('PURCHASE',1000,10000));
      await db.exec(`update rewards set status='${status}',confirmed_at=now()`);
      const original = await reward();
      const part = event('CANCEL',-400,-4000), rest = event('CANCEL',-600,-6000,{date:'20261007'});
      await sync(part); const partial = await snapshot();
      await sync(part); assert.deepEqual(await snapshot(),partial);
      await sync(rest);
      const r = await reward();
      assert.equal(r.status,status === 'PAID' ? 'PAID' : 'CANCELLED');
      assert.equal(Number(r.amount_sats),status === 'PAID' ? 1000 : 0);
      assert.equal(Number(r.paid_cancellation_loss_sats),status === 'PAID' ? 1000 : 0);
      assert.equal(Number(r.purchase_amount),0); assert.equal(r.cancellation_status,'FULL');
      assert.deepEqual(r.confirmed_at,original.confirmed_at);
      assert.equal(await effective(),0); assert.equal((await cancels()).length,2);
      const full = await snapshot(); await sync([...part,...rest]);
      assert.deepEqual(await snapshot(),full);
    });
  }
  it('split order, partition and batch boundaries produce the same effective sats', async () => {
    const parts = ['20261006','20261007'].map(date => event('CANCEL',-1,-100,{date})[0]);
    for (const batch of [[parts[0],parts[1]],[parts[1],parts[0]]]) {
      await db.exec('delete from coupang_cancellation_inbox; delete from rewards');
      await sync(event('PURCHASE',3,300),100000000);
      for (const part of batch) await sync([part],150000000);
      assert.equal(Number((await reward()).amount_sats),0);
      assert.equal(await effective(),0);
      assert.equal(Number((await reward()).purchase_amount),100);
    }
    await db.exec('delete from coupang_cancellation_inbox; delete from rewards');
    await sync([...event('PURCHASE',3,300),...event('CANCEL',-2,-200)],100000000);
    assert.equal(Number((await reward()).amount_sats),0);
    assert.equal(await effective(),0);
  });
  it('unmapped evidence remains visible without assigning a reward to any member', async () => {
    const cancel = event('CANCEL',-400,-4000,{subId:'unknown_channel'});
    const result = await sync(cancel);
    assert.equal(result.skipped[0].reason,'unmapped_subid');
    assert.equal((await inbox()).length,1); assert.equal((await inbox())[0].matched_user_id,null);
    assert.equal((await snapshot()).rewards.length,0);
    await sync(cancel); assert.equal((await inbox()).length,1);
    await assert.rejects(sync(event('PURCHASE',1000,10000)),/Conflicting order attribution/);
    assert.equal((await snapshot()).rewards.length,0); assert.equal((await inbox())[0].resolved_at,null);
  });
  it('retained attribution cannot silently follow a reassigned channel', async () => {
    await sync(event('CANCEL',-1000,-10000));
    const other = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await db.exec(`update profiles set coupang_sub_id=null where id='${member}'; insert into profiles values('${other}','test_channel')`);
    try {
      await assert.rejects(sync(event('PURCHASE',1000,10000)),/Retained cancellation ownership mismatch/);
      assert.equal((await snapshot()).rewards.length,0);
      assert.equal((await inbox())[0].resolved_at,null);
    } finally {
      await db.exec(`delete from profiles where id='${other}'; update profiles set coupang_sub_id='test_channel' where id='${member}'`);
    }
  });
  it('over-cancellation rolls back and preserves the prior balance and evidence', async () => {
    await sync(event('PURCHASE',1000,10000)); const original = await snapshot();
    await assert.rejects(sync(event('CANCEL',-1001,-10001)),/Negative remaining reward/);
    assert.deepEqual(await snapshot(),original); assert.equal((await inbox()).length,0);
  });
  it('inbox and RPC deny ordinary roles; revoked admin cannot mutate either', async () => {
    await sync(event('CANCEL',-1000,-10000));
    for (const role of ['anon','authenticated']) {
      await db.exec(`set role ${role}`);
      try {
        await assert.rejects(db.query('select * from coupang_cancellation_inbox'),{code:'42501'});
        await assert.rejects(db.query("select sync_coupang_rewards($1,'[]',90000000,now(),'upbit')",[admin]),{code:'42501'});
      } finally { await db.exec('reset role'); }
    }
    const original = await inbox();
    await db.exec('delete from admin_users');
    try { await assert.rejects(sync(event('PURCHASE',1000,10000)),/Admin required/); }
    finally { await db.query('insert into admin_users values($1)',[admin]); }
    assert.deepEqual(await inbox(),original);
  });
  it('migration reapplication preserves legacy data and attendance; replay does not backfill balances', async () => {
    await sync(event('PURCHASE',3,300),100000000);
    await db.exec("update rewards set btc_rate_source='legacy_fixed',btc_rate_at=null");
    await db.query(`insert into rewards(user_id,source_type,source_txn_key,amount_sats,status,confirmed_at)
      values($1,'ATTENDANCE','ATTENDANCE:test',100,'CONFIRMED',now())`,[member]);
    const original = await snapshot();
    await db.exec(fs.readFileSync(path.join(__dirname,'../supabase/migrations/202611090001_coupang_cancellation_safety.sql'),'utf8'));
    assert.deepEqual(await snapshot(),original);
    await sync(event('PURCHASE',3,300),150000000);
    assert.deepEqual(await snapshot(),original);
    await sync(event('CANCEL',-1,-100),150000000);
    const after = await snapshot();
    assert.deepEqual(after.rewards.find(r=>r.source_type==='ATTENDANCE'),original.rewards.find(r=>r.source_type==='ATTENDANCE'));
    const shop = after.rewards.find(r=>r.source_type==='SHOPPING');
    assert.equal(shop.btc_rate_source,'legacy_fixed'); assert.equal(shop.btc_rate_at,null);
    assert.equal(Number(shop.btc_krw_rate),100000000); assert.equal(Number(shop.amount_sats),1);
    assert.deepEqual(after.history.find(h=>h.event_type==='PURCHASE'),original.history[0]);
  });
  it('first application does not revalue an old rounding mismatch; duplicate replay is also unchanged', async () => {
    const old = fs.readFileSync(path.join(__dirname,'../supabase/migrations/202610210001_coupang_reward_live_rate.sql'),'utf8');
    const safety = fs.readFileSync(path.join(__dirname,'../supabase/migrations/202611090001_coupang_cancellation_safety.sql'),'utf8');
    // Temporarily install the actual previous RPC only, in this isolated database.
    await db.exec(old.slice(old.indexOf('create or replace function'),old.indexOf("notify pgrst")));
    try {
      await sync(event('PURCHASE',3,300),100000000);
      await sync(event('CANCEL',-1,-100),100000000);
      assert.equal(Number((await reward()).amount_sats),2);
      assert.equal((await reward()).cancellation_sats_adjustment,null);
      const original = await snapshot();
      await db.exec(safety); assert.deepEqual(await snapshot(),original);
      await sync([...event('PURCHASE',3,300),...event('CANCEL',-1,-100)],150000000);
      assert.deepEqual(await snapshot(),original);
      await sync(event('CANCEL',-1,-100,{date:'20261007'}),150000000);
      assert.equal(Number((await reward()).amount_sats),0);
      assert.equal(await effective(),0);
      for (const h of original.history) assert.deepEqual((await snapshot()).history.find(row=>row.id===h.id),h);
    } finally { await db.exec(safety); }
  });
  for (const status of ['CONFIRMED','PAID']) {
    it(`${status}: new purchases do not increase settled principal, even after full cancellation`, async () => {
      await sync(event('PURCHASE',1000,10000));
      await db.exec(`update rewards set status='${status}',confirmed_at=now()`);
      const late = event('PURCHASE',100,1000,{productId:'990002'});
      const original = await snapshot();
      assert.equal((await sync(late)).skipped[0].reason,'settled_purchase_requires_review');
      assert.deepEqual(await snapshot(),original);
      await sync(event('CANCEL',-1000,-10000));
      const full = await snapshot();
      assert.equal((await sync(late)).skipped[0].reason,'settled_purchase_requires_review');
      assert.deepEqual(await snapshot(),full);
    });
  }
});
