import { parseConnection } from '../../supabase/functions/alby-wallet-status/nwc.mjs';
import { digest, normalize } from './lnurl.mjs';

const reject = () => { throw Error('payout_configuration_invalid'); };

// Pin the entire reviewed app connection, including its client credential.
// Never derive the expected digest from the current value at startup.
export function pinnedConnection(env) {
  const uri=env('ALBY_PAYOUT_NWC_URL');
  if (!uri || digest(uri)!==env('BTCBACK_PAYOUT_NWC_SHA256')) reject();
  return parseConnection(uri,env('ALBY_PAYOUT_ALLOWED_RELAY'));
}

export function payoutProviders(raw) {
  let entries;
  try { entries=JSON.parse(raw); } catch { reject(); }
  if (!Array.isArray(entries) || !entries.length) reject();
  const providers=new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length!==2) reject();
    const [domain,key]=entry;
    if (typeof domain!=='string' || normalize('check@'+domain)!=='check@'+domain ||
        providers.has(domain) || typeof key!=='string' || !/^0[23][0-9a-f]{64}$/.test(key)) reject();
    providers.set(domain,key);
  }
  return providers;
}

// Alby Hub v1.24.10 LDK CalculateFeeReserveMsat, in integer msats.
export function feeReserveMsats(msats) {
  if (typeof msats!=='bigint' || msats<=0n) reject();
  const percent=(msats+99n)/100n;
  return percent>10000n?percent:10000n;
}
