import { createHandler } from '../alby-wallet-status/handler.mjs';
import { NwcError } from '../alby-wallet-status/nwc.mjs';
import { createNwcTransport } from '../../../server/payout/nwc-transport.mjs';

// Display only recognized capabilities. Never pass wallet-provided strings through.
const known = ['get_info','get_balance','lookup_invoice','pay_invoice','get_budget',
  'list_transactions','make_invoice','pay_keysend','multi_pay_invoice','multi_pay_keysend',
  'sign_message','create_connection','make_hold_invoice','cancel_hold_invoice','settle_hold_invoice'];
const reads = Object.freeze(['get_info','get_balance']);

export function createDiagnostic({env,fetcher=fetch,Socket=WebSocket,timeoutMs=15000}) {
  const settings={
    fetcher,
    env(name) {
      if (name==='ALBY_NWC_URL') return env('ALBY_PAYOUT_NWC_URL');
      if (name==='ALBY_NWC_ALLOWED_RELAY') return env('ALBY_PAYOUT_ALLOWED_RELAY');
      if (name==='SUPABASE_URL' || name==='SUPABASE_ANON_KEY') return env(name);
    },
    async readWallet(connection) {
      const key=Uint8Array.from(connection.secret.match(/../g),s=>parseInt(s,16));
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),timeoutMs);
      let transport;
      try {
        transport=createNwcTransport(connection,key,Socket,reads);
        const info=await transport.call('get_info',{},controller.signal);
        if (!Array.isArray(info.methods) || !info.methods.includes('get_balance') ||
            (info.network!=null && !['mainnet','bitcoin'].includes(info.network))) throw Error();
        const {balance}=await transport.call('get_balance',{},controller.signal);
        if (!Number.isSafeInteger(balance) || balance<0) throw Error();
        return {connected:true, methods:known.filter(m=>info.methods.includes(m)),
          balance_msats:String(balance), balance_sats:String(BigInt(balance)/1000n)};
      } catch {
        if (controller.signal.aborted) throw new NwcError('wallet_response_timeout','wallet');
        throw new NwcError('wallet_unverified','wallet');
      } finally {
        clearTimeout(timer);
        transport?.dispose();
        key.fill(0);
      }
    }
  };
  const handle=createHandler(settings);
  return async req=>{
    if (req.headers.get('X-BTCBack-Diagnostic')==='nwc-fingerprint') {
      // Capture only this request's exact URI when the shared handler reads it
      // after JWT and admin_users checks. No relay or wallet command here.
      let uri;
      const inspect=createHandler({
        fetcher,
        env(name) {
          const value=settings.env(name);
          if (name==='ALBY_NWC_URL') uri=value;
          return value;
        },
        async readWallet() {
          const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(uri));
          const hash=Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
          const pin=env('BTCBACK_PAYOUT_NWC_SHA256');
          if (pin===undefined) return {sha256:hash};
          return {matches:pin===hash};
        }
      });
      const response=await inspect(req);
      const {sha256,matches}=await response.json();
      return Response.json(response.ok ? {sha256,matches} : {connected:false},
        {status:response.status,headers:response.headers});
    }
    const response=await handle(req);
    const {connected,methods,balance_msats,balance_sats,checked_at}=await response.json();
    return Response.json(response.ok ? {connected,methods,balance_msats,balance_sats,checked_at} :
      {connected:false},{status:response.status,headers:response.headers});
  };
}
