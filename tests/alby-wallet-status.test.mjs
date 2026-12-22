import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { finalizeEvent, verifyEvent, getPublicKey, nip44 } from 'nostr-tools';
import { createWalletReader, parseConnection, NwcError } from '../supabase/functions/alby-wallet-status/nwc.mjs';
import { createHandler } from '../supabase/functions/alby-wallet-status/handler.mjs';
import { checkReadOnly } from '../scripts/check-alby-readonly.mjs';
import { createDiagnostic } from '../supabase/functions/alby-payout-status/handler.mjs';

function diagnostic(mode='success',balance=1234567,pin,uri=connection) {
  const socket=socketFixture(mode,balance,['get_info','get_balance','lookup_invoice','pay_invoice',secret,relay]);
  const names=[],requests=[];
  const handle=createDiagnostic({
    Socket:socket.Socket,timeoutMs:mode==='timeout'?100:3000,
    env(name) {
      names.push(name);
      return {SUPABASE_URL:'https://mock.invalid',SUPABASE_ANON_KEY:'anon',
        ALBY_PAYOUT_NWC_URL:uri,ALBY_PAYOUT_ALLOWED_RELAY:relay,BTCBACK_PAYOUT_NWC_SHA256:pin}[name];
    },
    async fetcher(url,options) {
      requests.push([url,options.method??'GET',options.headers.Authorization]);
      if(url.endsWith('/auth/v1/user')) return Response.json({id:'fixture-admin'},{status:mode==='invalid'?401:200});
      return Response.json([{user_id:mode==='nonadmin'?'someone-else':'fixture-admin'}],
        {status:mode==='admin_error'?500:200});
    }
  });
  const run=(method='GET',query='',headers={})=>handle(new Request('https://local.invalid/'+query,
    {method,headers:mode==='guest'?headers:{...headers,Authorization:'Bearer fixture'}}));
  return {...socket,names,requests,run};
}

const inspect={'X-BTCBack-Diagnostic':'nwc-fingerprint'};
test('payout fingerprint: exact original UTF-8, compare only after configuration, no wallet or secrets',async()=>{
  const uri=connection+'&relay=wss%3A%2F%2Fother.invalid&label=지갑';
  const hash=createHash('sha256').update(uri,'utf8').digest('hex');
  for(const [pin,expected] of [[undefined,{sha256:hash}],[hash,{matches:true}],
    ['0'.repeat(64),{matches:false}],['',{matches:false}],[hash.toUpperCase(),{matches:false}]]) {
    const probe=diagnostic('success',0,pin,uri);
    const response=await probe.run('GET','',inspect);
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const text=await response.text();
    for(const value of [uri,secret,relay,pubkey,'Bearer fixture']) assert.ok(!text.includes(value));
    assert.deepEqual(JSON.parse(text),expected);
    assert.deepEqual(probe.names,['SUPABASE_URL','SUPABASE_ANON_KEY','ALBY_PAYOUT_NWC_URL',
      'ALBY_PAYOUT_ALLOWED_RELAY','BTCBACK_PAYOUT_NWC_SHA256']);
    assert.equal(probe.requests.length,2);
    assert.ok(probe.requests.every(([,method])=>method==='GET'));
    assert.equal(probe.instances.length,0);
  }
  const broken=diagnostic('success',0,undefined,'invalid-'+secret);
  const response=await broken.run('GET','',inspect);
  assert.equal(response.status,503);
  assert.deepEqual(await response.json(),{connected:false});
  assert.equal(broken.instances.length,0);
});

test('payout fingerprint: no secret reads before authentication and admin authorization',async()=>{
  for(const [mode,status,method='GET',query=''] of [['guest',401],['invalid',401],['nonadmin',403],
    ['admin_error',503],['success',405,'POST'],['success',400,'GET','?pin=override']]) {
    const probe=diagnostic(mode);
    const response=await probe.run(method,query,inspect);
    assert.equal(response.status,status);
    assert.deepEqual(await response.json(),{connected:false});
    assert.ok(probe.names.every(name=>name.startsWith('SUPABASE_')));
    assert.equal(probe.instances.length,0);
  }
});

test('payout diagnostic: only two signed reads, restricted output and no privileged database access',async()=>{
  const probe=diagnostic();
  const response=await probe.run();
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const data=await response.json();
  assert.ok(Number.isFinite(Date.parse(data.checked_at)));
  assert.deepEqual(data,{connected:true,methods:['get_info','get_balance','lookup_invoice','pay_invoice'],
    balance_msats:'1234567',balance_sats:'1234',checked_at:data.checked_at});
  assert.deepEqual(probe.methods,['get_info','get_balance']);
  assert.deepEqual(probe.names,['SUPABASE_URL','SUPABASE_ANON_KEY','ALBY_PAYOUT_NWC_URL','ALBY_PAYOUT_ALLOWED_RELAY']);
  assert.deepEqual(probe.requests,[
    ['https://mock.invalid/auth/v1/user','GET','Bearer fixture'],
    ['https://mock.invalid/rest/v1/admin_users?select=user_id&user_id=eq.fixture-admin&limit=1','GET','Bearer fixture']
  ]);
  assert.equal(probe.instances.length,2);
  assert.ok(probe.instances.every(s=>s.closed && s.url===relay));
});

test('payout diagnostic: authentication and admin denial before credential access',async()=>{
  for(const [mode,status] of [['guest',401],['invalid',401],['nonadmin',403],['admin_error',503]]) {
    const probe=diagnostic(mode);
    const response=await probe.run();
    assert.equal(response.status,status);
    assert.deepEqual(await response.json(),{connected:false});
    assert.equal(probe.names.some(name=>name.startsWith('ALBY_')),false);
    assert.equal(probe.instances.length,0);
  }
  const probe=diagnostic();
  assert.equal((await probe.run('POST')).status,405);
  assert.equal((await probe.run('GET','?method=lookup_invoice')).status,400);
  assert.equal(probe.names.length,0);
});

test('payout diagnostic: no relay details on error or timeout, fail closed and close sockets',async()=>{
  for(const mode of ['connect_error','timeout','denied','forged','wrong_request','bad_cipher','bad_balance']) {
    const probe=diagnostic(mode,mode==='bad_balance'?-1:0);
    const response=await probe.run();
    assert.equal(response.status,mode==='timeout'?504:502);
    assert.deepEqual(await response.json(),{connected:false});
    assert.ok(probe.instances.length && probe.instances.every(s=>s.closed));
    assert.ok(probe.methods.every(m=>['get_info','get_balance'].includes(m)));
  }
});

const walletKey = new Uint8Array(32).fill(1);
const secret = '02'.repeat(32);
const pubkey = getPublicKey(walletKey);
const relay = 'wss://relay.example.test/';
const connection = `nostr+walletconnect://${pubkey}?relay=${encodeURIComponent(relay)}&secret=${secret}`;
const crypto = { finalizeEvent, verifyEvent, nip44 };

function socketFixture(mode = 'success', balance = 1234567, capabilities=['get_info','get_balance']) {
  const methods = [], instances = [];
  class Socket {
    readyState = 0;
    constructor(url) {
      this.url = url;
      instances.push(this);
      queueMicrotask(() => {
        if (mode === 'connect_timeout') return;
        if (mode === 'connect_error') return this.onerror?.({ message: secret });
        this.readyState = 1; this.onopen?.();
      });
    }
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame[0] !== 'EVENT') return;
      const event = frame[1];
      assert(verifyEvent(event));
      const shared = nip44.getConversationKey(walletKey, event.pubkey);
      const request = JSON.parse(nip44.decrypt(event.content, shared));
      methods.push(request.method);
      assert.deepEqual(request.params, {});
      assert(['get_info', 'get_balance'].includes(request.method));
      queueMicrotask(() => {
        if (mode === 'timeout') return;
        if (mode === 'closed') return this.onclose?.();
        if (mode === 'reject') return this.onmessage?.({ data: JSON.stringify(['OK', event.id, false, secret]) });
        if (mode === 'subscription') return this.onmessage?.({ data: JSON.stringify(['CLOSED', event.id, secret]) });
        if (mode === 'auth') return this.onmessage?.({ data: JSON.stringify(['AUTH', secret]) });
        const result = request.method === 'get_info' ? { methods: capabilities, alias: secret } : { balance };
        const payload = { result_type: request.method, result,
          error: mode === 'denied' ? { code: 'UNAUTHORIZED', message: secret } : null };
        const reply = finalizeEvent({ kind: 23195, created_at: Math.floor(Date.now() / 1000),
          tags: [['e', mode === 'wrong_request' ? 'bad' : event.id], ['p', event.pubkey]],
          content: mode === 'bad_cipher' ? 'bad' : nip44.encrypt(JSON.stringify(payload), shared) }, walletKey);
        if (mode === 'forged') reply.sig = '00'.repeat(64);
        this.onmessage?.({ data: JSON.stringify(['EVENT', event.id, reply]) });
      });
    }
    close() { this.closed = true; this.readyState = 3; }
  }
  return { Socket, methods, instances };
}

test('read-only diagnostic separates permission gating from transport success',async()=>{
  for(const full of [false,true]) {
    const capabilities=['get_info','get_balance',secret];
    if(full) capabilities.push('pay_invoice','lookup_invoice');
    const fixture=socketFixture('success',1234567,capabilities);
    const report=await checkReadOnly(parseConnection(connection,relay),fixture.Socket);
    assert.deepEqual(fixture.methods,full?['get_info','get_balance','get_info','get_balance']:
      ['get_info','get_balance','get_info']);
    assert.equal(report.phase2c,full?'ok':'missing_dispatch_methods');
    assert.equal(report.balance_sats,'1234');
    assert.equal(report.remainder_msats,'567');
    assert.equal(report.all_closed,true);
    assert.ok(!JSON.stringify(report).includes(secret));
  }
});

test('NWC: actual crypto, only read methods, msats precision and cleanup', async () => {
  const fixture = socketFixture();
  const result = await createWalletReader({ crypto, WebSocketImpl: fixture.Socket })(parseConnection(connection, relay));
  assert.deepEqual(result, { connected: true, balance_msats: '1234567', balance_sats: '1234' });
  assert.deepEqual(fixture.methods, ['get_info', 'get_balance']);
  assert(fixture.instances[0].closed);
  assert(!JSON.stringify(result).includes(secret));
});

test('NWC: bounded relay/wallet diagnostics, forged responses, no raw error leakage', async () => {
  for (const [mode, code] of Object.entries({ connect_timeout: 'relay_connect_timeout', connect_error: 'relay_connect_failed',
    timeout: 'wallet_response_timeout', closed: 'relay_closed', reject: 'relay_publish_rejected',
    subscription: 'relay_subscription_rejected', auth: 'relay_auth_required', denied: 'wallet_permission_denied',
    forged: 'wallet_response_timeout', wrong_request: 'wallet_response_timeout', bad_cipher: 'wallet_response_invalid' })) {
    const fixture = socketFixture(mode);
    await assert.rejects(createWalletReader({ crypto, WebSocketImpl: fixture.Socket, timeoutMs: 30 })(parseConnection(connection, relay)),
      e => e.code === code && !e.message.includes(secret));
    assert(fixture.instances[0].closed);
  }
});

test('NWC: zero accepted; negative, fractional and unsafe balances rejected', async () => {
  for (const balance of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100']) {
    const fixture = socketFixture('success', balance);
    const result = createWalletReader({ crypto, WebSocketImpl: fixture.Socket })(parseConnection(connection, relay));
    if (balance === 0) assert.equal((await result).balance_sats, '0');
    else await assert.rejects(result, e => e.code === 'wallet_response_invalid');
  }
});

test('NWC: invalid secrets and unapproved/insecure relays fail closed', () => {
  for (const uri of [undefined, connection.replace(secret, 'bad'), connection + '&secret=' + secret,
    connection.replace(encodeURIComponent(relay), 'ws%3A%2F%2Frelay.example.test%2F')])
    assert.throws(() => parseConnection(uri, relay), /nwc_configuration_invalid/);
  assert.throws(() => parseConnection(connection, 'wss://other.test'), /nwc_configuration_invalid/);
});

test('NWC: multiple relays select only the exact allowed URL regardless of order', async () => {
  const uriFor = values => `nostr+walletconnect://${pubkey}?secret=${secret}&` +
    values.map(value => `relay=${encodeURIComponent(value)}`).join('&');
  for (const values of [[relay, 'wss://other.test/'], ['wss://other.test/', relay],
    ['bad-url', 'ws://relay.example.test/', relay], [relay, relay, 'wss://other.test/']]) {
    const parsed = parseConnection(uriFor(values), relay.slice(0, -1));
    assert.equal(parsed.relay, relay);
    const fixture = socketFixture();
    await createWalletReader({ crypto, WebSocketImpl: fixture.Socket })(parsed);
    assert.deepEqual(fixture.instances.map(socket => socket.url), [relay]);
    assert.deepEqual(fixture.methods, ['get_info', 'get_balance']);
  }
  for (const values of [[], ['bad-url'], ['wss://other.test/', 'wss://another.test/'],
    ['wss://relay.example.test.evil.test/', 'wss://relay.example.test/v1'],
    ['wss://user:pass@relay.example.test/', relay + '?token=bad'],
    [relay + '#fragment', 'ws://relay.example.test/']]) {
    assert.throws(() => parseConnection(uriFor(values), relay), /nwc_configuration_invalid/);
  }
  for (const allowed of [undefined, 'bad-url', 'ws://relay.example.test/',
    'wss://user:pass@relay.example.test/', relay + '?token=bad', relay + '#fragment']) {
    assert.throws(() => parseConnection(uriFor([allowed, relay]), allowed), /nwc_configuration_invalid/);
  }
  const fixture = socketFixture('connect_error');
  await assert.rejects(createWalletReader({ crypto, WebSocketImpl: fixture.Socket })(
    parseConnection(uriFor(['wss://other.test/', relay]), relay)), e => e.code === 'relay_connect_failed');
  assert.deepEqual(fixture.instances.map(socket => socket.url), [relay], 'No fallback after connection failure');
});

test('handler: verified admin only, no DB writes, safe responses and request rejection', async () => {
  for (const mode of ['ok', 'anonymous', 'invalid', 'nonadmin', 'admin_error', 'auth_error']) {
    let reads = 0, calls = 0;
    const handler = createHandler({
      env: name => ({ SUPABASE_URL: 'https://auth.example.test', SUPABASE_ANON_KEY: 'anon', ALBY_NWC_URL: connection, ALBY_NWC_ALLOWED_RELAY: relay })[name],
      readWallet: async () => { reads++; return { connected: true, balance_sats: '1', balance_msats: '1000' }; },
      fetcher: async (url, options) => {
        calls++; assert.equal(options.headers.Authorization, 'Bearer test'); assert.equal(options.method, undefined);
        if (url.endsWith('/user')) return Response.json({ id: 'test-admin' }, { status: mode === 'invalid' ? 401 : mode === 'auth_error' ? 503 : 200 });
        assert(url.includes('/admin_users?'));
        return Response.json(mode === 'nonadmin' ? [] : [{ user_id: 'test-admin' }], { status: mode === 'admin_error' ? 500 : 200 });
      },
    });
    const response = await handler(new Request('https://local.test/', { headers: mode === 'anonymous' ? {} : { Authorization: 'Bearer test' } }));
    assert.equal(response.status, { ok: 200, anonymous: 401, invalid: 401, nonadmin: 403, admin_error: 503, auth_error: 503 }[mode]);
    assert.equal(reads, mode === 'ok' ? 1 : 0);
    if (mode === 'anonymous') assert.equal(calls, 0);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert(!(await response.text()).includes(secret));
    assert.equal((await handler(new Request('https://local.test/', { method: 'POST' }))).status, 405);
    assert.equal((await handler(new Request('https://local.test/?method=pay_invoice'))).status, 400);
  }
});

test('handler: wallet failures retain diagnostic stage without leaking secrets', async () => {
  for (const error of [new NwcError('relay_connect_timeout', 'relay-connect'),
    new NwcError('wallet_permission_denied', 'get_balance'), new Error(connection)]) {
    const handler = createHandler({
      env: name => ({ SUPABASE_URL: 'https://auth.example.test', SUPABASE_ANON_KEY: 'anon', ALBY_NWC_URL: connection, ALBY_NWC_ALLOWED_RELAY: relay })[name],
      fetcher: async url => Response.json(url.endsWith('/user') ? { id: 'admin' } : [{ user_id: 'admin' }]),
      readWallet: async () => { throw error; },
    });
    const response = await handler(new Request('https://local.test/', { headers: { Authorization: 'Bearer test' } }));
    assert.equal(response.status, error.code === 'relay_connect_timeout' ? 504 : 502);
    const body = await response.json();
    assert.equal(body.error, error instanceof NwcError ? error.code : 'request_failed');
    assert.equal(body.stage, error instanceof NwcError ? error.stage : 'wallet');
    assert(!JSON.stringify(body).includes(secret));
    assert(!Object.hasOwn(body, 'balance_sats'));
  }
});
