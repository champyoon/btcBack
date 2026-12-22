// Deno-only loopback check. No environment permissions or non-loopback network.
import assert from 'node:assert/strict';
import { createEndpoint } from '../supabase/functions/lightning-payout/endpoint.mjs';

Deno.test('HTTP preflight and repeated disabled payout over Deno.serve',async()=>{
  const calls=[];
  const endpoint=createEndpoint(name=>({SUPABASE_URL:'https://test.invalid',SUPABASE_ANON_KEY:'fixture'})[name],
    async url=>{
      calls.push(url);
      if (url==='https://test.invalid/auth/v1/user') return Response.json({id:'11111111-1111-4111-8111-111111111111'});
      if (url==='https://test.invalid/rest/v1/rpc/get_payout_balance')
        return Response.json({minimum_sats:'1000',available_sats:'3000',reservations_enabled:false});
      throw Error('unexpected request');
    });
  const server=Deno.serve({hostname:'127.0.0.1',port:0,onListen(){}},endpoint);
  const url='http://127.0.0.1:'+server.addr.port+'/functions/v1/lightning-payout';
  const origin='https://btcback.kr';
  try {
    const preflight=await fetch(url,{method:'OPTIONS',headers:{origin,'Access-Control-Request-Method':'POST'}});
    assert.equal(preflight.status,204);
    const body=JSON.stringify({amount_sats:'1000',lightning_address:'test@wallet.example',idempotency_key:crypto.randomUUID()});
    for(let i=0;i<2;i++) {
      const response=await fetch(url,{method:'POST',headers:{origin,Authorization:'Bearer fixture','Content-Type':'application/json'},body});
      assert.equal(response.status,403);
      assert.equal((await response.json()).error,'payout_disabled');
    }
    assert.equal(calls.length,4);
  } finally { await server.shutdown(); }
});
