import { generateSecretKey } from 'nostr-tools';
import { createNwcTransport } from './nwc-transport.mjs';
import bolt11 from 'bolt11';
import { Buffer } from 'node:buffer';
import { feeReserveMsats } from './policy.mjs';
import { digest } from './lnurl.mjs';

const hex = value => typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const money = value => Number.isSafeInteger(value) && value>=0;
const invalid = () => { throw Error('unverified_wallet_response'); };
const validProof = (proof,hash) => hex(proof) && digest(Buffer.from(proof,'hex'))===hash;

function payment(invoice,hash) {
  if (!hex(hash) || typeof invoice!=='string' || !invoice.startsWith('lnbc')) invalid();
  const decoded=bolt11.decode(invoice);
  const hashes=decoded.tags.filter(tag=>tag.tagName==='payment_hash');
  const amount=Number(decoded.millisatoshis);
  if (decoded.network.bech32!=='bc' || hashes.length!==1 || hashes[0].data!==hash ||
      !money(amount) || !amount || String(amount)!==decoded.millisatoshis) invalid();
  return {invoice,hash,amount};
}

export function connect(connection,key,Socket,limits,enabled) {
  const {sign,exchange,call}=createNwcTransport(connection,key,Socket,
    ['get_info','get_balance','pay_invoice','lookup_invoice']);
  const pending=new WeakMap();
  let verifiedApp=false;
  async function verify(item,signal,paid) {
    const {hash,amount,invoice}=item;
    const row=await call('lookup_invoice',{payment_hash:hash},signal);
    if (row.type!=='outgoing' || row.state!=='settled' || row.payment_hash!==hash ||
        row.amount!==amount || (row.invoice!=null && row.invoice!==invoice) ||
        !money(row.fees_paid) || (paid?.fees_paid!=null && paid.fees_paid!==row.fees_paid) ||
        (row.preimage!=null && !validProof(row.preimage,hash))) return null;
    const preimage=row.preimage ?? paid?.preimage;
    if (!validProof(preimage,hash)) return null;
    // Actual fees are persisted by finish_payout_dispatch, including on recovery.
    const reserve=feeReserveMsats(BigInt(amount));
    const delta=BigInt(row.fees_paid)-reserve;
    if (delta>0n) console.warn('payout_fee_overrun',{reserve_msats:String(reserve),
      actual_msats:String(row.fees_paid),excess_msats:String(delta)});
    return {status:'SUCCEEDED',hash,preimage,feeMsats:String(row.fees_paid)};
  }
  const allowed=(item,cap)=> enabled() && typeof cap==='bigint' && cap>0n &&
    (!limits.appName || verifiedApp) &&
    cap===feeReserveMsats(BigInt(item.amount)) &&
    BigInt(item.amount)+cap<=BigInt(Number.MAX_SAFE_INTEGER) && Date.parse(item.expires)>Date.now()+30000;
  return {
    async readWallet(signal) {
      verifiedApp=false;
      const info=await call('get_info',{},signal);
      if (limits.appName && info.metadata?.name!==limits.appName) invalid();
      if (!Array.isArray(info.methods) || !['get_balance','pay_invoice','lookup_invoice'].every(m=>info.methods.includes(m)) ||
          (info.network!=null && !['mainnet','bitcoin'].includes(info.network))) invalid();
      const {balance}=await call('get_balance',{},signal);
      if (!money(balance)) invalid();
      verifiedApp=true;
      return {connected:true,balance_msats:String(balance)};
    },
    async prepare({invoice,hash,expires},cap) {
      const item={...payment(invoice,hash),expires};
      if (!allowed(item,cap)) throw Error('wallet_policy_denied');
      const event=sign('pay_invoice',{invoice});
      const handle=Object.freeze({id:event.id});
      pending.set(handle,{event,item,cap});
      return handle;
    },
    async send(handle,signal) {
      const entry=pending.get(handle);
      if (!entry) throw Error('already_consumed');
      pending.delete(handle);
      const {item,event,cap}=entry;
      if (!allowed(item,cap)) return {status:'FAILED',hash:item.hash,definitelyUnpaid:true};
      const paid=await exchange('pay_invoice',event,signal,()=>allowed(item,cap));
      if (!validProof(paid.preimage,item.hash) || (paid.payment_hash!=null && paid.payment_hash!==item.hash) ||
          (paid.amount!=null && paid.amount!==item.amount) || (paid.fees_paid!=null && !money(paid.fees_paid))) return null;
      return verify(item,signal,paid);
    },
    async lookup(hash,signal,invoice,sats) {
      const item=payment(invoice,hash);
      if (BigInt(item.amount)!==BigInt(sats)*1000n) return null;
      return verify(item,signal);
    }
  };
}

// No network or environment secret in the protocol harness.
export function isolatedNwc(pubkey,Socket,limits) {
  if (!process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV==='production' || Socket===globalThis.WebSocket)
    throw Error('mock_forbidden');
  return connect({pubkey,relay:'wss://fixture.invalid/'},generateSecretKey(),Socket,limits,()=>true);
}
