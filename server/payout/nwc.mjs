import { parseConnection, createWalletReader } from '../../supabase/functions/alby-wallet-status/nwc.mjs';
import { finalizeEvent, verifyEvent, nip44 } from 'nostr-tools';
import { randomBytes } from 'node:crypto';

export function walletReader(env) {
  const reader = createWalletReader({ crypto:{ finalizeEvent, verifyEvent, nip44 } });
  return () => reader(parseConnection(env('ALBY_NWC_URL'),env('ALBY_NWC_ALLOWED_RELAY')));
}

// Only an injected test transport exists. No signing key or live relay sender.
export function mockNwc(transport) {
  if (!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV==='production') throw Error('mock_forbidden');
  const prepared=new WeakMap();
  async function call(method,params,signal) {
    const response=await transport.request({method,params},signal);
    if (response?.result_type!==method || response.error || !response.result) throw Error('unverified_response');
    return response.result;
  }
  function settled(result,hash) {
    if (result.payment_hash && result.payment_hash!==hash) return null;
    return {status:'SUCCEEDED',hash,preimage:result.preimage,
      feeMsats:Number.isSafeInteger(result.fees_paid)&&result.fees_paid>=0?String(result.fees_paid):null};
  }
  return {
    async readWallet(signal) {
      const {methods}=await call('get_info',{},signal);
      if (!Array.isArray(methods) || !['get_balance','pay_invoice','lookup_invoice'].every(m=>methods.includes(m)))
        throw Error('unsupported_wallet');
      const {balance}=await call('get_balance',{},signal);
      if (!Number.isSafeInteger(balance) || balance<0) throw Error('invalid_balance');
      return {connected:true,balance_msats:String(balance)};
    },
    async prepare({invoice,hash},feeCapMsats) {
      const event=Object.freeze({id:randomBytes(32).toString('hex')});
      prepared.set(event,{invoice,hash,feeCapMsats});
      return event;
    },
    async send(event,signal) {
      const item=prepared.get(event);
      if (!item) throw Error('already_consumed');
      prepared.delete(event);
      signal.throwIfAborted();
      if (transport.rejectLocally?.(item)) return {status:'FAILED',hash:item.hash,definitelyUnpaid:true};
      const response=await transport.request({method:'pay_invoice',params:{invoice:item.invoice}},signal,
        {eventId:event.id,feeCapMsats:item.feeCapMsats});
      if (response?.result_type!=='pay_invoice') return null;
      if (response.error || !response.result) return null;
      return settled(response.result,item.hash);
    },
    async lookup(hash,signal) {
      const result=await call('lookup_invoice',{payment_hash:hash},signal);
      if (result.type!=='outgoing' || result.payment_hash!==hash || result.state!=='settled') return null;
      return settled(result,hash);
    }
  };
}
