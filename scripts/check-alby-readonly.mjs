// Explicit local diagnostic. No automatic fallback to a spending credential.
import { pathToFileURL } from 'node:url';
import { finalizeEvent, verifyEvent, nip44 } from 'nostr-tools';
import { createWalletReader, parseConnection, NwcError } from '../supabase/functions/alby-wallet-status/nwc.mjs';
import { connect } from '../server/payout/alby.mjs';

const known = new Set(['get_info','get_balance','get_budget','lookup_invoice','list_transactions',
  'make_invoice','pay_invoice','pay_keysend','multi_pay_invoice','multi_pay_keysend','sign_message',
  'create_connection','make_hold_invoice','cancel_hold_invoice','settle_hold_invoice']);

export async function checkReadOnly(connection,Socket,timeoutMs=10000) {
  const key=Uint8Array.from(Buffer.from(connection.secret,'hex'));
  const shared=nip44.getConversationKey(key,connection.pubkey);
  const sockets=[];
  let methods=[];
  // Both adapters must pass this local method gate before publishing to the relay.
  class ReadOnlySocket extends Socket {
    constructor(url) {
      if (url!==connection.relay) throw Error('relay_denied');
      super(url);
      sockets.push(this);
    }
    send(raw) {
      const [kind,event]=JSON.parse(raw);
      if (kind==='EVENT') {
        const request=JSON.parse(nip44.decrypt(event.content,shared));
        if (!['get_info','get_balance'].includes(request.method) ||
            JSON.stringify(request.params)!=='{}' || event.kind!==23194 || !verifyEvent(event))
          throw Error('method_denied');
      } else if (!['REQ','CLOSE'].includes(kind)) throw Error('frame_denied');
      super.send(raw);
    }
  }
  // The existing reader verifies wallet signatures and e/p tags before decrypting.
  const crypto={finalizeEvent,verifyEvent,nip44:{getConversationKey:nip44.getConversationKey,encrypt:nip44.encrypt,
    decrypt(...args) {
      const plain=nip44.decrypt(...args);
      const data=JSON.parse(plain);
      if (data.result_type==='get_info' && !data.error && Array.isArray(data.result?.methods))
        methods=data.result.methods.filter(m=>known.has(m));
      return plain;
    }}};
  try {
    const reader=createWalletReader({crypto,WebSocketImpl:ReadOnlySocket,timeoutMs});
    const result=await reader(connection);
    const msats=BigInt(result.balance_msats);
    if (result.balance_sats!==String(msats/1000n)) throw Error('conversion');
    const report={reader:'ok',methods,balance_msats:String(msats),balance_sats:String(msats/1000n),
      remainder_msats:String(msats%1000n)};
    const signal=AbortSignal.timeout(timeoutMs*2);
    try {
      const adapter=connect(connection,key,ReadOnlySocket,{},()=>false);
      const current=await adapter.readWallet(signal);
      report.phase2c='ok';
      report.same_balance=current.balance_msats===result.balance_msats;
    } catch(error) {
      const restricted=!methods.includes('pay_invoice') || !methods.includes('lookup_invoice');
      report.phase2c=signal.aborted?'timeout':restricted && error.message==='unverified_wallet_response'
        ?'missing_dispatch_methods':'unverified';
    }
    // close() can be asynchronous on a real WebSocket.
    for (let i=0;i<40 && sockets.some(s=>s.readyState!==3);i++)
      await new Promise(resolve=>setTimeout(resolve,50));
    report.all_closed=sockets.every(s=>s.readyState===3);
    return report;
  } finally {
    key.fill(0);
    shared.fill(0);
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const {ALBY_NWC_URL,ALBY_NWC_ALLOWED_RELAY}=process.env;
    if (!ALBY_NWC_URL || !ALBY_NWC_ALLOWED_RELAY) {
      console.error('missing_read_only_configuration');
      process.exitCode=2;
    } else {
      const report=await checkReadOnly(parseConnection(ALBY_NWC_URL,ALBY_NWC_ALLOWED_RELAY),WebSocket);
      console.log(JSON.stringify(report));
      if (!report.all_closed || report.phase2c!=='ok' || !report.same_balance) process.exitCode=1;
    }
  } catch(error) {
    console.error(error instanceof NwcError ? error.code : 'read_only_probe_failed');
    process.exitCode=1;
  }
}
