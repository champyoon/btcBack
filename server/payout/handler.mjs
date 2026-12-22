import { normalize, resolveInvoice, digest } from './lnurl.mjs';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { connect } from './alby.mjs';
import { pinnedConnection, payoutProviders, feeReserveMsats } from './policy.mjs';
export { walletReader } from './nwc.mjs';
const remoteDatabases = new WeakSet();

const messages = {
  SENDING:'Bitcoin 지급을 진행하고 있습니다.', RESERVED:'Bitcoin 지급을 진행하고 있습니다.',
  FAILED:'현재 Bitcoin 지급이 어렵습니다. 잠시 후 다시 시도해 주세요.',
  amount:'출금 가능 Bitcoin을 초과했습니다.', address:'Lightning Address를 확인해 주세요.',
  SUCCEEDED:'Bitcoin 지급이 완료되었습니다.',
  UNKNOWN:'지급 상태를 확인 중입니다. 다시 요청하지 마세요.'
};
function reply(state, status=200) {
  return Response.json({ message:messages[state] ?? messages.FAILED }, { status, headers:{'Cache-Control':'no-store'} });
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const hex = /^[a-f0-9]{64}$/;
const digits = s => typeof s==='string' && /^\d{1,30}$/.test(s);

export function supabase(env, request=fetch) {
  async function call(path, token, body) {
    const key = env(token ? 'SUPABASE_ANON_KEY' : 'SUPABASE_SERVICE_ROLE_KEY');
    const response = await request(env('SUPABASE_URL') + path, {
      method:body?'POST':'GET', headers:{apikey:key,Authorization:token || 'Bearer '+key,'Content-Type':'application/json'},
      body:JSON.stringify(body), signal:AbortSignal.timeout(10000), redirect:'error'
    });
    if (!response.ok) throw Object.assign(Error('request_failed'),{status:response.status});
    return response.json();
  }
  const db = {
    user:token=>call('/auth/v1/user',token),
    balance:token=>call('/rest/v1/rpc/get_payout_balance',token,{}),
    rpc:(name,body)=>call('/rest/v1/rpc/'+name,null,body),
    async unresolved(id) {
      if (!uuid.test(id)) throw Error('invalid_attempt');
      const rows=await call('/rest/v1/payout_attempts?payout_id=eq.'+id+
        '&status=in.(SENDING,UNKNOWN)&select=payout_id,nwc_request_event_id,payment_hash,status,payouts!inner(status,payment_hash,invoice,amount_sats::text)',null);
      if (!Array.isArray(rows) || rows.length!==1) throw Error('invalid_attempt');
      return rows[0];
    }
  };
  remoteDatabases.add(db);
  return db;
}

async function bounded(work, timeout) {
  const signal=AbortSignal.timeout(timeout);
  return Promise.race([work(signal),new Promise((_,reject)=>
    signal.addEventListener('abort',()=>reject(Error('timeout')),{once:true}))]);
}

// Only a verified preimage proves success. An ambiguous response never releases funds.
export function outcome(result,hash) {
  if (result?.hash!==hash || !hex.test(hash)) return 'UNKNOWN';
  if (result.status==='SUCCEEDED' && typeof result.preimage==='string' && hex.test(result.preimage) &&
      digest(Buffer.from(result.preimage,'hex'))===hash) return 'SUCCEEDED';
  if (result.status==='FAILED' && result.definitelyUnpaid===true && !result.preimage) return 'FAILED';
  return 'UNKNOWN';
}

async function finish(db,id,event,hash,result) {
  const state=outcome(result,hash);
  const saved=await db.rpc('finish_payout_dispatch',{p_id:id,p_event:event,p_hash:hash,
    p_result:state,p_fee:state==='SUCCEEDED' && digits(result.feeMsats)?result.feeMsats:null});
  if (saved!==state) throw Error('unverified_write');
  return state;
}

// Trusted operator worker only. Never mount this as a member route.
export async function reconcileAttempt(db,attempt,lookup,timeout=10000) {
  if (remoteDatabases.has(db) || !process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV==='production') throw Error('disabled');
  return reconcile(db,attempt,lookup,timeout);
}

async function reconcile(db,attempt,lookup,timeout) {
  const {payout_id:id,nwc_request_event_id:event,payment_hash:hash,status}=attempt;
  if (!['SENDING','UNKNOWN'].includes(status) || !uuid.test(id) || !hex.test(event) || !hex.test(hash))
    throw Error('invalid_attempt');
  let result;
  try { result=await bounded(signal=>lookup(hash,signal,attempt.payouts?.invoice,attempt.payouts?.amount_sats),timeout); }
  catch { return 'UNKNOWN'; }
  if (outcome(result,hash)==='UNKNOWN') return 'UNKNOWN';
  return finish(db,id,event,hash,result);
}

function productionWallet(recovery=false,env=name=>process.env[name]) {
  const production=()=>env('NODE_ENV')==='production' && !env('NODE_TEST_CONTEXT') &&
    env('BTCBACK_DEPLOYMENT')==='production' && !env('CI');
  const enabled=()=>production() && env('BTCBACK_PAYOUT_MODE')==='live';
  try {
    if (!enabled() && !(recovery && production() && env('BTCBACK_PAYOUT_MODE')==='lookup')) return null;
    const providers=recovery?null:payoutProviders(env('BTCBACK_PAYOUT_PROVIDERS'));
    const limits={appName:'BTCBack-Payout-Test'};
    const cfg=pinnedConnection(env);
    const key=Uint8Array.from(Buffer.from(cfg.secret,'hex'));
    const adapter=connect(cfg,key,WebSocket,limits,()=>!recovery && enabled());
    if (recovery) return {lookup:adapter.lookup};
    return {adapter,readWallet:adapter.readWallet,providers};
  } catch { return null; }
}

// Operator-only, no HTTP route. Reload the durable attempt, never generate an invoice.
export async function recoverProductionPayout(id) {
  const wallet=productionWallet(true);
  if (!wallet) throw Error('disabled');
  const db=supabase(name=>process.env[name]);
  try {
    const row=await db.unresolved(id);
    if (row.payout_id!==id || row.payouts.status!==row.status ||
        row.payouts.payment_hash!==row.payment_hash || !digits(row.payouts.amount_sats)) return 'UNKNOWN';
    return await reconcile(db,row,wallet.lookup,20000);
  } catch { return 'UNKNOWN'; }
}

export function createProductionHandler() {
  const wallet=productionWallet();
  if (!wallet) return async()=>reply('FAILED',503);
  return handler({...wallet,db:supabase(name=>process.env[name]),timeout:20000},true);
}

// Resolve production credentials only after member and policy checks.
export function createEdgePayout(env,request=fetch) {
  // Local burst protection before the balance RPC takes its transaction lock.
  // Durable reservation limits and idempotency remain in PostgreSQL.
  const counts=new Map();
  let resetAt=0;
  function limited(id) {
    const now=Date.now();
    if (now>=resetAt) { counts.clear(); resetAt=now+60000; }
    if (!counts.has(id) && counts.size>=4096) return true;
    const count=(counts.get(id) ?? 0)+1;
    counts.set(id,count);
    return count>10;
  }
  return handler({db:supabase(env,request),limited,timeout:20000,
    loadWallet:()=>request===fetch ? productionWallet(false,env) : null},true);
}

export function createHandler(options) {
  return handler(options,false);
}

function handler(options,live) {
  const {db,readLnurl,timeout=10000,loadWallet}=options;
  return async req => {
    // Only the closed production factory pairs the wallet with PostgREST.
    if (!live && (remoteDatabases.has(db) || !process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV==='production'))
      return reply('FAILED',503);
    if (req.method!=='POST' || new URL(req.url).search) return reply('FAILED',405);
    const bearer=req.headers.get('Authorization');
    if (!/^Bearer \S+$/i.test(bearer)) return reply('FAILED',401);
    let user,balance;
    try { user=await db.user(bearer); } catch (error) {
      return reply('FAILED',loadWallet && ![400,401,403].includes(error.status)?503:401);
    }
    if (typeof user?.id!=='string' || !uuid.test(user.id) || user.is_anonymous) return reply('FAILED',401);
    if (options.limited?.(user.id)) return reply('FAILED',429);
    // The member RPC checks APPROVED and reads only the JWT owner's balance.
    try { balance=await db.balance(bearer); } catch (error) {
      if (loadWallet && error.status!==403) return reply('FAILED',error.status===401?401:503);
      return reply('FAILED',403);
    }
    if (!digits(balance?.available_sats) || !digits(balance.minimum_sats) || BigInt(balance.minimum_sats)<1n)
      return reply('FAILED',503);
    let body;
    try { body=await req.json(); } catch { return reply('FAILED',400); }
    if (!body || Object.keys(body).sort().join()!=='amount_sats,idempotency_key,lightning_address' ||
        typeof body.idempotency_key!=='string' || !uuid.test(body.idempotency_key) ||
        !(digits(body.amount_sats) || Number.isSafeInteger(body.amount_sats))) return reply('FAILED',400);
    const amount=BigInt(body.amount_sats), msats=amount*1000n;
    if (amount<=0n || amount<BigInt(balance.minimum_sats) || msats>9007199254740991n) return reply('FAILED',400);
    const feeReserve=feeReserveMsats(msats);
    if (msats+feeReserve>BigInt(Number.MAX_SAFE_INTEGER)) return reply('FAILED',400);
    let address;
    try { address=normalize(body.lightning_address); } catch { return reply('address',400); }
    if (balance.reservations_enabled!==true) {
      if (loadWallet && balance.reservations_enabled===false)
        return Response.json({error:'payout_disabled',message:'출금 기능을 준비 중입니다.'},{status:403});
      return reply('FAILED',503);
    }
    const {adapter,readWallet,providers}=(loadWallet?loadWallet():options) ?? {};
    if (!adapter) return reply('FAILED',503);
    if (!providers?.has(address.split('@')[1])) return reply('address',400);
    const params={p_member:user.id,p_key:body.idempotency_key,p_address:address,p_amount:String(amount)};
    let snapshot,wallet,invoice,event;
    try {
      snapshot=await db.rpc('payout_dispatch_snapshot',params);
      if (snapshot.status) return reply(snapshot.status,snapshot.status==='amount'?400:200);
      if (!uuid.test(snapshot.reservation_id)) return reply('UNKNOWN',202);
    } catch { return reply('FAILED',503); }
    async function release(reason='FAILED',code=503) {
      try {
        const cancelled=await db.rpc('cancel_reserved_payout',{p_payout_id:snapshot.reservation_id});
        if (cancelled.status==='CANCELLED') return reply(reason,code);
      } catch { /* No confirmation of release. */ }
      return reply('UNKNOWN',202);
    }
    try {
      wallet=await bounded(readWallet,timeout);
      if (wallet?.connected!==true || !digits(wallet.balance_msats) ||
          BigInt(wallet.balance_msats)<msats+feeReserve) return release();
    } catch { return release(); }
    try {
      invoice=await bounded(signal=>resolveInvoice(address,msats,providers,signal,readLnurl),timeout);
    } catch { return release('address',400); }
    let dispatch;
    try {
      // prepare is local only. The signed request ID must be durable before transmission.
      event=await adapter.prepare(invoice,feeReserve);
      if (!hex.test(event.id)) return release();
    } catch { return release(); }
    try {
      dispatch=await db.rpc('begin_payout_dispatch',{...params,p_generation:snapshot.generation,
        p_balance_msats:wallet.balance_msats,p_fee_cap_msats:String(feeReserve),
        p_invoice:invoice.invoice,p_hash:invoice.hash,p_event:event.id,p_expires_at:invoice.expires});
    } catch { return reply('UNKNOWN',202); }
    if (dispatch.status) return reply(dispatch.status);
    if (dispatch.dispatch_id!==snapshot.reservation_id) return reply('UNKNOWN',202);
    let result;
    try {
      if (live || db.unresolved) {
        const row=await db.unresolved(dispatch.dispatch_id);
        if (row.payout_id!==dispatch.dispatch_id || row.status!=='SENDING' || row.payouts.status!=='SENDING' ||
            row.nwc_request_event_id!==event.id || row.payment_hash!==invoice.hash ||
            row.payouts.payment_hash!==invoice.hash || row.payouts.invoice!==invoice.invoice ||
            row.payouts.amount_sats!==String(amount)) return reply('UNKNOWN',202);
      }
      if (Date.parse(invoice.expires)<=Date.now()+30000) result={status:'FAILED',definitelyUnpaid:true,hash:invoice.hash};
      else result=await bounded(signal=>adapter.send(event,signal),timeout);
    } catch { result=null; }
    try {
      const state=await finish(db,dispatch.dispatch_id,event.id,invoice.hash,result);
      return reply(state,state==='UNKNOWN'?202:200);
    } catch { return reply('UNKNOWN',202); }
  };
}
