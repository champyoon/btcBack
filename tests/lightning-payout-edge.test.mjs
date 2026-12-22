import test from 'node:test';
import assert from 'node:assert/strict';
import { createEndpoint } from '../supabase/functions/lightning-payout/endpoint.mjs';
import { digest, resolveInvoice } from '../server/payout/lnurl.mjs';
import { nip44, generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from 'nostr-tools';
import bolt11 from 'bolt11';

const origin='https://btcback.kr';
const user='11111111-1111-4111-8111-111111111111';
const input={amount_sats:'1000',lightning_address:'test@wallet.example',idempotency_key:'22222222-2222-4222-8222-222222222222'};
function req(body=input,headers={},method='POST') {
  return new Request('https://test.invalid/functions/v1/lightning-payout',{
    method,headers:{origin,authorization:'Bearer synthetic','content-type':'application/json',...headers},
    body:method==='POST'?JSON.stringify(body):undefined});
}
function fixture(mode='disabled') {
  const calls=[],keys=[];
  const handle=createEndpoint(name=>{
    keys.push(name);
    return {SUPABASE_URL:'https://mock.invalid',SUPABASE_ANON_KEY:'public-test'}[name];
  },async (url,options)=>{
    calls.push({url,...options});
    const fail=status=>Response.json({error:'private-detail'},{status});
    if (url==='https://mock.invalid/auth/v1/user')
      return mode==='bad'?fail(401):Response.json({id:user,is_anonymous:mode==='anonymous'});
    if (url==='https://mock.invalid/rest/v1/rpc/get_payout_balance') {
      if (mode==='blocked') return fail(403);
      if (mode==='down') return fail(500);
      return Response.json({available_sats:'42000',minimum_sats:'1000',reservations_enabled:mode==='enabled'});
    }
    throw Error('forbidden');
  });
  function check(n) {
    assert.equal(calls.length,n);
    assert.ok(keys.every(k=>['SUPABASE_URL','SUPABASE_ANON_KEY'].includes(k)));
    for (const c of calls) {
      assert.equal(c.headers.Authorization,'Bearer synthetic');
      assert.equal(c.headers.apikey,'public-test');
      assert.equal(c.redirect,'error');
      if (c.method==='POST') {
        assert.equal(c.url,'https://mock.invalid/rest/v1/rpc/get_payout_balance');
        assert.equal(c.body,'{}');
      } else assert.equal(c.url,'https://mock.invalid/auth/v1/user');
    }
  }
  return {handle,check};
}

test('CORS, method, JWT presence and streamed request limit precede any RPC',async()=>{
  const {handle,check}=fixture();
  const preflight=await handle(req(null,{'access-control-request-method':'POST',
    'access-control-request-headers':'authorization, apikey, content-type',authorization:''},'OPTIONS'));
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('access-control-allow-origin'),origin);
  const bad=await handle(req(input,{origin:origin+'.evil.invalid'}));
  assert.equal(bad.status,403);
  assert.equal(bad.headers.get('access-control-allow-origin'),null);
  assert.equal((await handle(req(input,{origin:'null'}))).status,403);
  assert.equal((await handle(req(null,{'access-control-request-method':'DELETE'},'OPTIONS'))).status,403);
  assert.equal((await handle(req(null,{},'GET'))).status,405);
  assert.equal((await handle(req(input,{authorization:''}))).status,401);
  assert.equal((await handle(req(input,{'content-type':'text/plain'}))).status,415);
  assert.equal((await handle(req('x'.repeat(2049)))).status,413);
  check(0);
});

test('auth rejection, non-approved and policy failures are private and never dispatch',async()=>{
  for(const [mode,status,count] of [['bad',401,1],['anonymous',401,1],['blocked',403,2],['down',503,2],['enabled',503,2]]) {
    const {handle,check}=fixture(mode);
    const result=await handle(req());
    assert.equal(result.status,status);
    assert.doesNotMatch(await result.text(),/private-detail|42000|synthetic|public-test/);
    check(count);
  }
});

test('disabled payout accepts integer and string sats without dispatch or wallet access',async()=>{
  const {handle,check}=fixture();
  const original=globalThis.WebSocket;
  let connections=0;
  const amounts=[1000,'1000',999,0,-1,1000.5,Number.MAX_SAFE_INTEGER+1,true,[1000],null];
  try {
    globalThis.WebSocket=class { constructor(){ connections++; throw Error('unexpected wallet access'); } };
    for (const amount_sats of amounts) {
      const r=await handle(req({...input,amount_sats,lightning_address:'test@example.com'}));
      if (amount_sats===1000 || amount_sats==='1000') {
        assert.equal(r.status,403);
        assert.equal((await r.json()).error,'payout_disabled');
      } else assert.equal(r.status,400);
    }
  } finally {
    globalThis.WebSocket=original;
  }
  check(amounts.length*2);
  assert.equal(connections,0);
});

test('disabled member replay, invalid inputs, owner spoofing and burst limit',async()=>{
  const {handle,check}=fixture();
  for(let i=0;i<2;i++) {
    const r=await handle(req());
    assert.equal(r.status,403);
    assert.equal(r.headers.get('cache-control'),'no-store');
    assert.equal((await r.json()).error,'payout_disabled');
  }
  for(const patch of [{amount_sats:'999'},{amount_sats:'1.5'},{lightning_address:'bad'},
      {user_id:user},{idempotency_key:[user]},{status:'SUCCEEDED'},{available_sats:'100000'},{amount_sats:-1}])
    assert.equal((await handle(req({...input,...patch}))).status,400);
  assert.equal((await handle(req())).status,429);
  check(21);
});

test('runtime smoke: SHA-256, NIP-44, Schnorr and synthetic mainnet BOLT11 decode',async()=>{
  assert.equal(typeof WebSocket,'function');
  assert.equal(digest('abc'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const a=generateSecretKey(),b=generateSecretKey();
  const content=nip44.encrypt('probe',nip44.getConversationKey(a,getPublicKey(b)));
  const event=finalizeEvent({kind:23194,content,tags:[],created_at:1},a);
  assert.ok(verifyEvent(JSON.parse(JSON.stringify(event))));
  assert.equal(nip44.decrypt(content,nip44.getConversationKey(b,event.pubkey)),'probe');
  const address=input.lightning_address;
  const metadata=JSON.stringify([['text/plain','test'],['text/identifier',address]]);
  const signed=bolt11.sign(bolt11.encode({millisatoshis:'1000000',timestamp:Math.floor(Date.now()/1000),
    tags:[{tagName:'payment_hash',data:digest('fixture')},{tagName:'purpose_commit_hash',data:digest(metadata)}]}),'11'.repeat(32));
  const invoice=await resolveInvoice(address,1000000n,new Map([['wallet.example',signed.payeeNodeKey]]),
    new AbortController().signal,async url=>url.pathname==='/cb'?{pr:signed.paymentRequest}:
      {tag:'payRequest',metadata,minSendable:1,maxSendable:2000000,callback:'https://wallet.example/cb'});
  assert.equal(invoice.hash,digest('fixture'));
});

test('Wallet of Satoshi allows only its exact HTTPS payreq callback and still checks the invoice',async()=>{
  const host='walletofsatoshi.com',address='fixture@'+host;
  const callback='https://livingroomofsatoshi.com/api/v1/lnurl/payreq/11111111-2222-4333-8444-555555555555';
  const metadata=JSON.stringify([['text/plain','test'],['text/identifier',address]]);
  const signed=bolt11.sign(bolt11.encode({millisatoshis:'1000000',timestamp:Math.floor(Date.now()/1000),
    tags:[{tagName:'payment_hash',data:digest('wos')},{tagName:'purpose_commit_hash',data:digest(metadata)}]}),'11'.repeat(32));
  let calls;
  const run=(url,domain=host,key=signed.payeeNodeKey)=>{
    calls=[];
    return resolveInvoice('fixture@'+domain,1000000n,new Map([[domain,key]]),new AbortController().signal,async target=>{
      calls.push(target.href);
      return calls.length===1 ? {tag:'payRequest',metadata:metadata.replace(host,domain),
        minSendable:1,maxSendable:2000000,callback:url} : {pr:signed.paymentRequest};
    });
  };
  assert.equal((await run(callback)).hash,digest('wos'));
  assert.deepEqual(calls,['https://'+host+'/.well-known/lnurlp/fixture',callback+'?amount=1000000']);
  await assert.rejects(run(callback,host,'02'+'00'.repeat(32)),/invalid_destination/);
  assert.equal(calls.length,2);
  await assert.rejects(run(callback,'other.example'),/invalid_destination/);
  assert.equal(calls.length,1);
  for(const bad of [callback.replace('https:','http:'),callback.replace('://','://user@'),
    callback.replace('.com/','.com.evil.example/'),callback.replace('.com/','.com:444/'),
    callback.replace('livingroomofsatoshi.com','127.0.0.1'),callback.replace('payreq','other'),
    callback.slice(0,-1),callback+'?amount=1',callback+'?other=1',callback+'#fragment']) {
    await assert.rejects(run(bad),/invalid_destination/);
    assert.equal(calls.length,1);
  }
});
