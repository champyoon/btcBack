import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { generateSecretKey, getPublicKey, nip44, finalizeEvent, verifyEvent } from 'nostr-tools';
import bolt11 from 'bolt11';
import { digest } from '../server/payout/lnurl.mjs';
import { isolatedNwc } from '../server/payout/alby.mjs';
import { createHandler, createProductionHandler, recoverProductionPayout, reconcileAttempt } from '../server/payout/handler.mjs';

const preimage='ab'.repeat(32),hash=digest(Buffer.from(preimage,'hex'));
const address='test@wallet.example', metadata=JSON.stringify([['text/plain','test'],['text/identifier',address]]);
const signed=bolt11.sign(bolt11.encode({millisatoshis:'1000000',timestamp:Math.floor(Date.now()/1000),
  tags:[{tagName:'payment_hash',data:hash},{tagName:'purpose_commit_hash',data:digest(metadata)}]}),'11'.repeat(32));
const invoice={invoice:signed.paymentRequest,hash,expires:new Date(Date.now()+600000).toISOString()};
const limits={};
const signal=()=>AbortSignal.timeout(3000);

// In-memory relay, real NIP-44 encryption and Schnorr signatures in both directions.
function fixture(mode='ok',policy=limits) {
  const secret=generateSecretKey(),pubkey=getPublicKey(secret);
  const calls=[];
  class Socket {
    constructor(url) { assert.equal(url,'wss://fixture.invalid/'); queueMicrotask(()=>this.onopen?.()); }
    close() {}
    send(raw) {
      const [type,event]=JSON.parse(raw);
      if (type==='REQ') {this.sub=event;return;}
      assert.equal(this.sub,event.id);
      assert.ok(verifyEvent(event));
      assert.equal(event.kind,23194);
      const shared=nip44.getConversationKey(secret,event.pubkey);
      const {method,params}=JSON.parse(nip44.decrypt(event.content,shared));
      calls.push({method,id:event.id});
      let result;
      if (method==='get_info') result={methods:['get_balance','lookup_invoice','pay_invoice'],network:'mainnet',
        metadata:{name:mode==='otherApp'?'different':'BTCBack-Payout-Test'}};
      else if (method==='get_balance') result={balance:1010000};
      else if (method==='pay_invoice') {
        assert.deepEqual(params,{invoice:invoice.invoice});
        if (mode==='closed') return this.onclose();
        if (mode==='timeout') return;
        result={preimage,fees_paid:100};
        if (mode==='proof') result.preimage='12'.repeat(32);
        if (mode==='hash') result.payment_hash='12'.repeat(32);
      } else {
        assert.deepEqual(params,{payment_hash:hash});
        result={type:'outgoing',state:'settled',amount:1000000,fees_paid:100,payment_hash:hash,preimage,invoice:invoice.invoice};
        if (mode==='incoming') result.type='incoming';
        if (mode==='pending') result.state='pending';
        if (mode==='wrongAmount') result.amount++;
        if (mode==='wrongFee') result.fees_paid++;
        if (mode==='wrongInvoice') result.invoice='other';
      }
      if(mode==='overrun' && result.fees_paid!=null) result.fees_paid=10001;
      const body={result_type:method,result};
      if (mode==='failure') {body.error={code:'PAYMENT_FAILED'};body.result=null;}
      if (mode==='malformed') body.result_type='get_info';
      const reply=finalizeEvent({kind:23195,created_at:Math.floor(Date.now()/1000),
        tags:[['e',mode==='wrongEvent'?'00'.repeat(32):event.id],['p',event.pubkey],['encryption','nip44_v2']],
        content:nip44.encrypt(JSON.stringify(body),shared)},secret);
      if (mode==='forged') reply.sig='00'.repeat(64);
      this.onmessage({data:JSON.stringify(['EVENT',this.sub,reply])});
    }
  }
  return {adapter:isolatedNwc(pubkey,Socket,policy),calls};
}

test('disabled and test runtime cannot select live wallet even with production flags',async()=>{
  assert.equal((await createProductionHandler()()).status,503);
  const copy=process.env;
  try {
    process.env={NODE_TEST_CONTEXT:copy.NODE_TEST_CONTEXT,NODE_ENV:'production',BTCBACK_DEPLOYMENT:'production',
      BTCBACK_PAYOUT_MODE:'live',get ALBY_PAYOUT_NWC_URL(){assert.fail('must not read secret');}};
    assert.equal((await createProductionHandler()()).status,503);
    await assert.rejects(recoverProductionPayout(randomUUID()),/disabled/);
  } finally { process.env=copy; }
});

test('pinned app requires signed connection name before preparing a payment',async()=>{
  const policy={...limits,appName:'BTCBack-Payout-Test'};
  for(const mode of ['ok','otherApp']) {
    const {adapter,calls}=fixture(mode,policy);
    await assert.rejects(adapter.prepare(invoice,10000n));
    if(mode==='otherApp') {
      await assert.rejects(adapter.readWallet(signal()));
      await assert.rejects(adapter.prepare(invoice,10000n));
      assert.deepEqual(calls.map(c=>c.method),['get_info']);
    } else {
      await adapter.readWallet(signal());
      assert.ok((await adapter.prepare(invoice,10000n)).id);
      assert.deepEqual(calls.map(c=>c.method),['get_info','get_balance']);
    }
  }
});

test('signed balance, one durable event, settlement and no second publication',async()=>{
  const {adapter,calls}=fixture();
  assert.deepEqual(await adapter.readWallet(signal()),{connected:true,balance_msats:'1010000'});
  const event=await adapter.prepare(invoice,10000n);
  assert.equal(calls.length,2);
  const result=await adapter.send(event,signal());
  assert.equal(result.status,'SUCCEEDED');
  assert.equal(result.feeMsats,'100');
  assert.equal(calls[2].id,event.id);
  assert.equal(calls[3].method,'lookup_invoice');
  await assert.rejects(adapter.send(event,signal()),/already_consumed/);
  assert.equal(calls.length,4);
});

test('unproven or excessive wallet fee bound and invoice hash mismatch stop before broadcast',async()=>{
  for(const cap of [undefined,9999n,10001n]) {
    const {adapter,calls}=fixture();
    await assert.rejects(adapter.prepare(invoice,cap));
    assert.equal(calls.length,0);
  }
  await assert.rejects(fixture().adapter.prepare({...invoice,hash:'00'.repeat(32)},10000n));
});

for(const mode of ['closed','failure','malformed','wrongEvent','forged','timeout','proof','hash','incoming','pending',
  'wrongAmount','wrongFee','wrongInvoice']) {
  test('no confirmed payment on '+mode,async()=>{
    const {adapter,calls}=fixture(mode);
    const event=await adapter.prepare(invoice,10000n);
    const controller=new AbortController();
    const promise=adapter.send(event,controller.signal);
    if (mode==='timeout') queueMicrotask(()=>controller.abort());
    if (['closed','failure','malformed','wrongEvent','forged','timeout'].includes(mode)) await assert.rejects(promise);
    else assert.equal(await promise,null);
    assert.equal(calls.filter(c=>c.method==='pay_invoice').length,1);
  });
}

test('lost completion write, restart and lookup-only recovery using persisted invoice',async()=>{
  const {adapter,calls}=fixture();
  const id=randomUUID(),user=randomUUID(),key=randomUUID();
  let attempt;
  const db={unresolved:async()=>attempt,user:async()=>({id:user}),balance:async()=>({available_sats:'1000',minimum_sats:'1000',reservations_enabled:true}),
    rpc:async(name,p)=>{
      if (name==='payout_dispatch_snapshot') return attempt?{status:attempt.status}:{reservation_id:id,generation:'1'};
      if (name==='begin_payout_dispatch') {
        attempt={payout_id:id,payment_hash:p.p_hash,nwc_request_event_id:p.p_event,status:'SENDING',
          payouts:{invoice:p.p_invoice,amount_sats:p.p_amount,status:'SENDING',payment_hash:p.p_hash}};
        return {dispatch_id:id};
      }
      throw Error('lost DB write');
    }};
  const send=createHandler({db,adapter,readWallet:adapter.readWallet,
    providers:new Map([['wallet.example',signed.payeeNodeKey]]),readLnurl:async url=>url.pathname==='/cb'?
      {pr:invoice.invoice}:{tag:'payRequest',metadata,minSendable:1,maxSendable:2000000,callback:'https://wallet.example/cb'}});
  const request=()=>new Request('https://test.invalid',{method:'POST',headers:{Authorization:'Bearer synthetic'},
    body:JSON.stringify({amount_sats:'1000',lightning_address:address,idempotency_key:key})});
  assert.equal((await send(request())).status,202);
  await send(request());
  assert.equal(calls.filter(c=>c.method==='pay_invoice').length,1);
  assert.equal(calls.at(-1).method,'lookup_invoice');
  const restarted=fixture();
  let saved;
  const store={rpc:async(name,p)=>{assert.equal(name,'finish_payout_dispatch');saved=p;return p.p_result;}};
  assert.equal(await reconcileAttempt(store,attempt,fixture('pending').adapter.lookup),'UNKNOWN');
  assert.equal(saved,undefined);
  attempt.status='UNKNOWN';
  assert.equal(await reconcileAttempt(store,attempt,restarted.adapter.lookup),'SUCCEEDED');
  assert.equal(saved.p_event,attempt.nwc_request_event_id);
  assert.equal(saved.p_fee,'100');
  assert.deepEqual(restarted.calls.map(c=>c.method),['lookup_invoice']);
});

test('verified fee overrun remains settled and cannot be published again',async t=>{
  const warn=t.mock.method(console,'warn',()=>{});
  const {adapter,calls}=fixture('overrun');
  const event=await adapter.prepare(invoice,10000n);
  const result=await adapter.send(event,signal());
  assert.equal(result.status,'SUCCEEDED');
  assert.equal(result.feeMsats,'10001');
  assert.deepEqual(warn.mock.calls[0].arguments,['payout_fee_overrun',
    {reserve_msats:'10000',actual_msats:'10001',excess_msats:'1'}]);
  await assert.rejects(adapter.send(event,signal()),/already_consumed/);
  assert.equal(calls.filter(c=>c.method==='pay_invoice').length,1);
});
