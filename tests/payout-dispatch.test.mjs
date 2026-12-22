import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import bolt11 from 'bolt11';
import { createHandler, reconcileAttempt } from '../server/payout/handler.mjs';
import { digest, publicIPv4, httpsJson } from '../server/payout/lnurl.mjs';
import { mockNwc } from '../server/payout/nwc.mjs';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const one='11111111-1111-4111-8111-111111111111', two=randomUUID();
const address='test@wallet.example', metadata=JSON.stringify([['text/identifier',address],['text/plain','test']]);
const preimage='12'.repeat(32), hash=digest(Buffer.from(preimage,'hex'));
function signed({msats='1000000',age=0,commit=digest(metadata),key='11'.repeat(32),network}={}) {
  return bolt11.sign(bolt11.encode({network,millisatoshis:msats,timestamp:Math.floor(Date.now()/1000)-age,
    tags:[{tagName:'payment_hash',data:hash},{tagName:'purpose_commit_hash',data:commit},{tagName:'expire_time',data:600}]}),key);
}
const invoice=signed();
const providers=new Map([['wallet.example',invoice.payeeNodeKey]]);
const request=(key=randomUUID(),amount='1000',extra={},token=one)=>new Request('https://test.invalid/payout',{
  method:'POST',headers:token?{Authorization:'Bearer '+token}:{},
  body:JSON.stringify({amount_sats:amount,idempotency_key:key,lightning_address:address,...extra})
});
test('synthetic signed invoices, role-restricted dispatch and recovery',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const fixture=read('./postgres/payout-fixture.sql').split('create role anon;')[1];
  await db.exec('create role anon;'+fixture.replace(/^\\ir (.*)$/gm,(_,p)=>read('./postgres/'+p.trim())));
  await db.exec(read('../supabase/migrations/202612120001_payout_dispatch.sql'));
  await db.exec(`insert into auth.users values('${two}','second@example.test',now());
    update profiles set member_status='APPROVED' where id='${two}';
    insert into rewards(user_id,source_type,merchant,source_txn_key,amount_sats,status,confirmed_at)
    values('${two}','SHOPPING','COUPANG','test-two',1000,'CONFIRMED',now());`);
  const query=async sql=>(await db.query(sql)).rows[0];
  const reset=()=>db.exec('delete from payout_attempts;delete from payout_allocations;delete from payouts;');
  async function invoke(role,user,fn,params={}) {
    return db.transaction(async tx=>{
      await tx.exec('set local role '+role);
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[user]);
      const args=Object.keys(params).map((k,i)=>k+'=> $'+(i+1)).join(',');
      return (await tx.query('select public.'+fn+'('+args+') r',Object.values(params))).rows[0].r;
    });
  }
  const rpc=(fn,p)=>invoke('service_role','',fn,p);
  let sends=0;
  const options={
    db:{user:async token=>({id:token.slice(7)}),balance:token=>invoke('authenticated',token.slice(7),'get_payout_balance'),rpc},
    providers,
    readWallet:async()=>({connected:true,balance_msats:'1010000'}),
    readLnurl:async url=>url.pathname==='/callback'?{pr:invoice.paymentRequest}:
      {tag:'payRequest',metadata,minSendable:1,maxSendable:2000000,callback:'https://wallet.example/callback'},
    adapter:{prepare:async()=>({id:randomBytes(32).toString('hex')}),send:async()=>{
      sends++;return {status:'SUCCEEDED',preimage,hash,feeMsats:'1000'};
    }}
  };
  const handler=overrides=>createHandler({...options,...overrides});
  const params={p_member:one,p_key:randomUUID(),p_amount:'1000',p_address:address};
  await t.test('dynamic fee reserve, exact wallet boundary, durable actual fee and replay',async()=>{
    for (const [sats,fee] of [[1000,10000],[3400,34000],[5000,50000]]) {
      await db.query("update rewards set amount_sats=$1 where user_id=$2",[sats,one]);
      const msats=sats*1000,pr=signed({msats:String(msats)}).paymentRequest;
      let wallet=msats+fee-1,executions=0,claim;
      const send=handler({
        db:{...options.db,rpc:(name,p)=>{if(name==='begin_payout_dispatch') claim=p;return rpc(name,p);}},
        readWallet:async()=>({connected:true,balance_msats:String(wallet)}),
        readLnurl:async url=>url.pathname==='/callback'?{pr}:{...await options.readLnurl(url),maxSendable:msats},
        adapter:{...options.adapter,send:async()=>{
          executions++;return {status:'SUCCEEDED',preimage,hash,feeMsats:String(fee+1)};
        }}
      });
      assert.equal((await send(request(randomUUID(),String(sats)))).status,503);
      assert.equal(claim,undefined);
      assert.equal(executions,0);
      wallet++;
      const key=randomUUID();
      for(let i=0;i<2;i++) assert.equal((await send(request(key,String(sats)))).status,200);
      assert.equal(claim.p_fee_cap_msats,String(fee));
      assert.equal(executions,1);
      assert.deepEqual(await query('select status,fee_paid_msats::text fee from payout_attempts'),
        {status:'SUCCEEDED',fee:String(fee+1)});
      await reset();
    }
    await db.query("update rewards set amount_sats=1000 where user_id=$1",[one]);
  });
  await t.test('unsafe principal or principal plus reserve rejected before reservation',async()=>{
    let calls=0;
    const send=handler({db:{...options.db,rpc:()=>{calls++;}}});
    for(const amount of ['9007199254740','9007199254741','9223372036854775807'])
      assert.equal((await send(request(randomUUID(),amount))).status,400);
    assert.equal(calls,0);
  });
  await t.test('single pinned DNS lookup and no redirect following',async()=>{
    let dnsCalls=0,connections=0,pinned;
    await assert.rejects(httpsJson(new URL('https://wallet.example/'),new AbortController().signal,
      async()=>[{family:4,address:++dnsCalls===1?'8.8.8.8':'127.0.0.1'}],
      (url,options,respond)=>{
        connections++;
        options.lookup(url.hostname,{},(_,ip)=>pinned=ip);
        respond({statusCode:302,headers:{location:'http://127.0.0.1'},destroy(){}});
        return {on(){}};
      }));
    assert.equal(dnsCalls,1);assert.equal(connections,1);assert.equal(pinned,'8.8.8.8');
  });
  await t.test('one durable execution claim per reservation across workers',async()=>{
    const snapshot=await rpc('payout_dispatch_snapshot',params);
    const claim=()=>rpc('begin_payout_dispatch',{...params,p_generation:snapshot.generation,p_balance_msats:'1010000',
      p_fee_cap_msats:10000,p_invoice:invoice.paymentRequest,p_hash:hash,p_event:randomBytes(32).toString('hex'),
      p_expires_at:new Date(Date.now()+60000).toISOString()});
    const results=await Promise.all([claim(),claim()]);
    assert.equal(results.filter(r=>r.dispatch_id===snapshot.reservation_id).length,1);
    assert.equal(results.filter(r=>r.status==='SENDING').length,1);
    assert.equal((await query('select count(*)::int n from payout_attempts')).n,1);
    await reset();
  });
  await t.test('disabled policy and ineligible rewards',async()=>{
    const disabled=handler({db:{...options.db,balance:async()=>({reservations_enabled:false})}});
    assert.equal((await disabled(request())).status,503);
    for(const status of ['PENDING','CANCELLED']){
      await db.exec(`update rewards set status='${status}' where user_id='${one}'`);
      assert.equal((await handler()(request())).status,400);
    }
    await db.exec(`update rewards set status='CONFIRMED' where user_id='${one}'`);
    assert.equal((await query('select count(*)::int n from payouts')).n,0);
  });
  await t.test('mock NWC persisted claim, single execution, interruption and outgoing lookup',async()=>{
    let calls=0;
    const adapter=mockNwc({request:async({method,params},signal,context)=>{
      const reply=result=>({result_type:method,result});
      if(method==='get_info')return reply({methods:['get_balance','pay_invoice','lookup_invoice']});
      if(method==='get_balance')return reply({balance:1010000});
      if(method==='lookup_invoice')return reply({type:'outgoing',state:'settled',payment_hash:params.payment_hash,preimage,fees_paid:12});
      calls++;
      const row=await query('select * from payout_attempts');
      assert.equal(row.status,'SENDING');assert.equal(row.nwc_request_event_id,context.eventId);
      assert.equal(params.invoice,invoice.paymentRequest);
      if(calls===2)throw Error('disconnect');
      return reply({preimage,fees_paid:12});
    }});
    const send=handler({adapter,readWallet:adapter.readWallet});
    const key=randomUUID();
    await Promise.all([send(request(key)),send(request(key))]);
    assert.equal(calls,1);
    assert.equal((await query('select fee_paid_msats::text fee from payout_attempts')).fee,'12');
    await reset();
    await send(request());const attempt=await query('select * from payout_attempts');
    assert.equal(attempt.status,'UNKNOWN');
    assert.equal(await reconcileAttempt({rpc},attempt,adapter.lookup),'SUCCEEDED');
    await reset();
    const crashKey=randomUUID();
    const interrupted=handler({adapter,readWallet:adapter.readWallet,db:{...options.db,rpc:async(fn,p)=>{
      const result=await rpc(fn,p);
      if(fn==='begin_payout_dispatch')throw Error('lost claim response');
      return result;
    }}});
    assert.equal((await interrupted(request(crashKey))).status,202);
    assert.equal((await query('select status from payout_attempts')).status,'SENDING');
    await send(request(crashKey));assert.equal(calls,2);
    await reset();
  });
  await t.test('member cannot bypass dispatch, guest and unapproved rejected',async()=>{
    for(const role of ['anon','authenticated']) {
      await assert.rejects(invoke(role,one,'reserve_payout',{p_amount_sats:1000,p_lightning_address:address,p_idempotency_key:randomUUID()}),/permission denied/);
      await assert.rejects(invoke(role,one,'payout_dispatch_snapshot',params),/permission denied/);
    }
    assert.equal((await handler()(request(undefined,'1000',{},''))).status,401);
    await db.exec(`update profiles set member_status='BLOCKED' where id='${two}'`);
    assert.equal((await handler()(request(undefined,'1000',{},two))).status,403);
    await db.exec(`update profiles set member_status='APPROVED' where id='${two}'`);
    for(const req of [request(undefined,'999'),request(undefined,'1001'),request(undefined,'1000',{user_id:two}),
      request(undefined,'1000',{lightning_address:'bad'})])assert.equal((await handler()(req)).status,400);
    assert.equal((await handler({adapter:null})(request())).status,503);
  });
  await t.test('wallet principal, fee headroom and connection errors fail privately',async()=>{
    for(const readWallet of [async()=>({connected:true,balance_msats:'999999'}),async()=>({connected:true,balance_msats:'1009999'}),
      async()=>{throw Error('private-wallet-secret');}]) {
      const res=await handler({readWallet})(request());
      assert.equal(res.status,503);assert.doesNotMatch(await res.text(),/999999|1009999|private-wallet-secret/);
    }
  });
  await t.test('reject private DNS, untrusted callbacks, amount, expiry, network, commitment and signer',async()=>{
    for(const ip of ['127.0.0.1','169.254.169.254','192.168.1.1','10.0.0.1','100.64.0.1','0.0.0.0'])
      assert.throws(()=>publicIPv4([{family:4,address:ip}]));
    for(const patch of [{metadata:'[]'},{callback:'https://127.0.0.1/'},{callback:'http://wallet.example/'},{minSendable:1000001},{maxSendable:999999},
      {pr:'lntb1invalid'},{pr:signed({msats:'999999'}).paymentRequest},{pr:signed({age:900}).paymentRequest},
      {pr:signed({commit:'bb'.repeat(32)}).paymentRequest},{pr:signed({key:'22'.repeat(32)}).paymentRequest}]) {
      await reset();
      const res=await handler({readLnurl:async url=>({...await options.readLnurl(url),...patch})})(request());
      assert.equal(res.status,400);
      assert.equal((await query('select status from payouts')).status,'CANCELLED');
    }
    assert.equal(sends,0);assert.equal((await query('select count(*)::int n from payout_attempts')).n,0);
  });
  await t.test('two members compete for one wallet; only one dispatch and no stale reuse',async()=>{
    await reset();
    let release;
    const gate=new Promise(r=>release=r);
    let readers=0;
    const send=handler({readWallet:async()=>{readers++;await gate;return options.readWallet();}});
    const key=randomUUID();
    const first=send(request(key));
    const second=await send(request(key,'1000',{},two));
    release();
    const responses=[await first,second];
    assert.equal(readers,1);
    assert.equal(sends,1);assert.equal(responses.filter(r=>r.status===200).length,1);
    const row=await query('select user_id,status from payouts');
    assert.equal(row.status,'SUCCEEDED');
    const replay=await handler()(request(key,'1000',{},row.user_id));
    assert.match(await replay.text(),/완료/);assert.equal(sends,1);
    const other=row.user_id===one?two:one;
    await assert.rejects(rpc('begin_payout_dispatch',{...params,p_member:other,p_generation:0,p_balance_msats:'1010000',
      p_fee_cap_msats:10000,p_invoice:'dummy',p_hash:'ab'.repeat(32),p_event:'cd'.repeat(32),p_expires_at:new Date(Date.now()+60000).toISOString()}),/wallet_unavailable/);
  });
  await t.test('definite rejection releases; timeout and forged success hold until verified recovery',async()=>{
    for(const state of ['FAILED','timeout','forged','lost-write']) {
      await reset();let count=0;
      const key=randomUUID();
      const send=handler({timeout:100,db:{...options.db,rpc:(name,p)=>{
        if(state==='lost-write' && name==='finish_payout_dispatch')throw Error('offline');
        return rpc(name,p);
      }},adapter:{...options.adapter,send:async()=>{
        count++;
        if(state==='timeout')return new Promise(resolve=>setTimeout(resolve,200));
        if(state==='FAILED')return {hash,status:'FAILED',definitelyUnpaid:true};
        return {hash,status:'SUCCEEDED',preimage:state==='forged'?'ff'.repeat(32):preimage};
      }}});
      await send(request(key));await send(request(key));
      assert.equal(count,1);
      const row=await query('select * from payout_attempts');
      assert.equal(row.status,state==='FAILED'?'FAILED':state==='lost-write'?'SENDING':'UNKNOWN');
      assert.equal((await options.db.balance('Bearer '+one)).available_sats,state==='FAILED'?'1000':'0');
      if(state==='FAILED')continue;
      await send(request(randomUUID(),'1000',{},two));assert.equal(count,1);
      assert.equal(await reconcileAttempt({rpc},row,async()=>({status:'NOT_FOUND'})),'UNKNOWN');
      assert.equal(await reconcileAttempt({rpc},row,async paymentHash=>({hash:paymentHash,status:'SUCCEEDED',preimage})),'SUCCEEDED');
      assert.equal(count,1);
      const final={p_id:row.payout_id,p_event:row.nwc_request_event_id,p_hash:hash,p_fee:null};
      await assert.rejects(rpc('finish_payout_dispatch',{...final,p_result:'FAILED'}),/terminal_payout/);
    }
  });
});
