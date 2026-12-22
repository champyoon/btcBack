import { lookup } from 'node:dns/promises';
import { Buffer } from 'node:buffer';
import { get } from 'node:https';
import { createHash } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import bolt11 from 'bolt11';

export const digest = value => createHash('sha256').update(value).digest('hex');
const invalid = () => { throw Error('invalid_destination'); };

export function normalize(address) {
  if (typeof address !== 'string' || address.length > 254) invalid();
  const parts = /^([A-Za-z0-9][A-Za-z0-9._+-]{0,63})@([A-Za-z0-9.-]+)$/.exec(address.trim());
  if (!parts) invalid();
  const domain = parts[2].toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(domain) ||
      domain.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) invalid();
  return parts[1] + '@' + domain;
}

export function publicIPv4(records) {
  if (!records.length || records.some(r => r.family !== 4 || ipaddr.parse(r.address).range() !== 'unicast')) invalid();
  return records[0].address;
}

// Pin the vetted address for this TLS connection, retaining hostname verification.
export async function httpsJson(url, signal, dns=lookup, request=get) {
  if (url.protocol!=='https:' || url.username || url.password || url.port) invalid();
  const ip = publicIPv4(await dns(url.hostname, { all:true, family:4 }));
  signal.throwIfAborted();
  return new Promise((resolve,reject) => {
    request(url, { agent:false, family:4, signal, lookup:(_host,_opts,cb)=>cb(null,ip,4) }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(Error()); return; }
      const chunks = [];
      let bytes = 0;
      res.on('error',reject);
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 32768) res.destroy(Error());
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); } catch { reject(Error()); }
      });
    }).on('error',reject);
  });
}

export async function resolveInvoice(address, msats, providers, signal, read = httpsJson) {
  const [name,host] = normalize(address).split('@');
  const key = providers.get(host);
  if (!/^0[23][a-f0-9]{64}$/.test(key)) invalid();
  const endpoint = new URL('https://' + host + '/.well-known/lnurlp/' + encodeURIComponent(name));
  const data = await read(endpoint,signal);
  if (data.tag !== 'payRequest' || data.status === 'ERROR' ||
      !Number.isSafeInteger(data.minSendable) || !Number.isSafeInteger(data.maxSendable) ||
      data.minSendable < 1 || msats < data.minSendable || msats > data.maxSendable ||
      typeof data.metadata !== 'string' || typeof data.callback !== 'string') invalid();
  const metadata = JSON.parse(data.metadata);
  if (!Array.isArray(metadata) || !metadata.every(item=>Array.isArray(item) && item.length===2 &&
      item.every(value=>typeof value==='string' && value.length>0)) ||
      metadata.filter(([type])=>type==='text/plain').length!==1 ||
      metadata.filter(([type])=>type==='text/identifier').length!==1 ||
      !metadata.some(([type,value])=>type==='text/identifier' && value===address)) invalid();
  const callback = new URL(data.callback);
  const wosCallback = host === 'walletofsatoshi.com' &&
    callback.origin === 'https://livingroomofsatoshi.com' &&
    data.callback === callback.origin + callback.pathname &&
    /^\/api\/v1\/lnurl\/payreq\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(callback.pathname);
  if ((callback.origin !== endpoint.origin && !wosCallback) || callback.username || callback.password || callback.hash ||
      callback.searchParams.has('amount')) invalid();
  callback.searchParams.set('amount',String(msats));
  const { pr, status } = await read(callback,signal);
  if (status === 'ERROR' || typeof pr !== 'string' || pr.length > 8192 || !pr.startsWith('lnbc')) invalid();
  const decoded = bolt11.decode(pr);
  const tags = name => decoded.tags.filter(t=>t.tagName===name).map(t=>t.data);
  const hashes = tags('payment_hash'), commitments = tags('purpose_commit_hash'), expiry = tags('expire_time');
  const expires = decoded.timestamp + (expiry[0] ?? 3600);
  if (decoded.network.bech32 !== 'bc' || decoded.millisatoshis !== String(msats) ||
      decoded.payeeNodeKey !== key || hashes.length !== 1 || !/^[a-f0-9]{64}$/.test(hashes[0]) ||
      commitments.length !== 1 || commitments[0] !== digest(data.metadata) || tags('description').length ||
      expiry.length > 1 || !Number.isSafeInteger(expires) || decoded.timestamp > Date.now()/1000+30 ||
      expires <= Date.now()/1000+30) invalid();
  return { invoice:pr, hash:hashes[0], expires:new Date(expires*1000).toISOString() };
}
