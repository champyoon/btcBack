import test from 'node:test';
import assert from 'node:assert/strict';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { digest, normalize, resolveInvoice } from '../server/payout/lnurl.mjs';
import { feeReserveMsats, payoutProviders, pinnedConnection } from '../server/payout/policy.mjs';

test('only the pinned synthetic connection and exact approved relay are accepted',()=>{
  const relay='wss://fixture.invalid/';
  const url='nostr+walletconnect://'+getPublicKey(generateSecretKey())+'?relay='+encodeURIComponent(relay)+
    '&secret='+Array.from(generateSecretKey(),b=>b.toString(16).padStart(2,'0')).join('');
  const config={ALBY_PAYOUT_NWC_URL:url,ALBY_PAYOUT_ALLOWED_RELAY:relay,BTCBACK_PAYOUT_NWC_SHA256:digest(url)};
  const read=overrides=>pinnedConnection(name=>({...config,...overrides})[name]);
  assert.equal(read({}).relay,relay);
  for(const patch of [{ALBY_PAYOUT_NWC_URL:url+'&other=1'},{BTCBACK_PAYOUT_NWC_SHA256:undefined},
      {ALBY_PAYOUT_ALLOWED_RELAY:'wss://other.invalid'},{ALBY_PAYOUT_NWC_URL:undefined}])
    assert.throws(()=>read(patch));
});

test('LDK v1.24.10: per-payment fee reserve rounds up with a 10 sat minimum',()=>{
  for(const [amount,fee] of [[1n,10000n],[1000000n,10000n],[1000001n,10001n],
      [3400000n,34000n],[5000000n,50000n],[9007199254740991n,90071992547410n]]) {
    assert.equal(feeReserveMsats(amount),fee);
  }
  for(const invalid of [undefined,0n,-1n,1.1,'1000']) assert.throws(()=>feeReserveMsats(invalid));
});

test('multiple exact provider pins, independent addresses, no wildcard or fallback',async()=>{
  const key='02'+getPublicKey(generateSecretKey());
  const providers=payoutProviders(JSON.stringify([['one.example',key],['two.example',key]]));
  for(const address of ['a@one.example','b@ONE.EXAMPLE','b@two.example'])
    assert.equal(providers.get(normalize(address).split('@')[1]),key);
  for(const list of [[],{},[['*.example',key]],[['one.example','bad']],[['one.example',key],['one.example',key]],
      [['ONE.example',key]],[['one.example/path',key]],[['one.example',key],['bad',key]]])
    assert.throws(()=>payoutProviders(JSON.stringify(list)));
  let requests=0;
  await assert.rejects(resolveInvoice('a@sub.one.example',1000000n,providers,new AbortController().signal,()=>requests++));
  assert.equal(requests,0);
});
