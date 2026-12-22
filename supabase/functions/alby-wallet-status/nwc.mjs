export class NwcError extends Error {
  constructor(code, stage) { super(code); this.code = code; this.stage = stage; }
}

export function parseConnection(value, allowedRelay) {
  try {
    const url = new URL(value);
    const relays = url.searchParams.getAll('relay');
    const secrets = url.searchParams.getAll('secret');
    const allowed = new URL(allowedRelay);
    if (allowed.protocol !== 'wss:' || allowed.username || allowed.password ||
        allowed.hash || allowed.search) throw new Error();
    // Ignore unselected entries; never connect to them or use them as fallback.
    const relay = relays.map(value => {
      try { return new URL(value); } catch { return null; }
    }).find(candidate => candidate?.href === allowed.href);
    if (!['nostr+walletconnect:', 'nostrwalletconnect:'].includes(url.protocol) ||
        !/^[a-f0-9]{64}$/i.test(url.hostname) || url.username || url.password || url.port ||
        (url.pathname && url.pathname !== '/') || url.hash || !relay || secrets.length !== 1 ||
        !/^[a-f0-9]{64}$/i.test(secrets[0]) || relay.protocol !== 'wss:' ||
        relay.username || relay.password || relay.hash || relay.search ||
        relay.href !== allowed.href) throw new Error();
    return { relay: relay.href, pubkey: url.hostname.toLowerCase(), secret: secrets[0] };
  } catch { throw new NwcError('nwc_configuration_invalid', 'configuration'); }
}

// Only read-only NIP-47 methods are exposed; no generic command API.
export function createWalletReader({ crypto, WebSocketImpl = WebSocket, timeoutMs = 10000 }) {
  return async connection => {
    let socket;
    const key = Uint8Array.from(connection.secret.match(/../g), hex => parseInt(hex, 16));
    let conversationKey;
    try { conversationKey = crypto.nip44.getConversationKey(key, connection.pubkey); }
    catch { key.fill(0); throw new NwcError('nwc_configuration_invalid', 'configuration'); }
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new NwcError('relay_connect_timeout', 'relay-connect')), timeoutMs);
        const finish = error => { clearTimeout(timer); error ? reject(error) : resolve(); };
        try {
          socket = new WebSocketImpl(connection.relay);
          socket.onopen = () => finish();
          socket.onerror = () => finish(new NwcError('relay_connect_failed', 'relay-connect'));
          socket.onclose = () => finish(new NwcError('relay_closed', 'relay-connect'));
        } catch { finish(new NwcError('relay_connect_failed', 'relay-connect')); }
      });
      const request = method => new Promise((resolve, reject) => {
        let event, subscription;
        const timer = setTimeout(() => finish(new NwcError('wallet_response_timeout', method)), timeoutMs);
        const finish = (error, result) => {
          clearTimeout(timer);
          socket.onmessage = socket.onerror = socket.onclose = null;
          try { if (subscription && socket.readyState === 1) socket.send(JSON.stringify(['CLOSE', subscription])); } catch { /* best effort */ }
          error ? reject(error) : resolve(result);
        };
        socket.onerror = () => finish(new NwcError('relay_transport_failed', method));
        socket.onclose = () => finish(new NwcError('relay_closed', method));
        socket.onmessage = message => {
          try {
            if (typeof message.data !== 'string' || message.data.length > 65536) return;
            const frame = JSON.parse(message.data);
            if (frame[0] === 'OK' && frame[1] === event.id && frame[2] === false)
              return finish(new NwcError('relay_publish_rejected', method));
            if (frame[0] === 'CLOSED' && frame[1] === subscription)
              return finish(new NwcError('relay_subscription_rejected', method));
            if (frame[0] === 'AUTH') return finish(new NwcError('relay_auth_required', method));
            if (frame[0] !== 'EVENT' || frame[1] !== subscription) return;
            const reply = frame[2];
            if (!crypto.verifyEvent(reply) || reply.kind !== 23195 || reply.pubkey !== connection.pubkey ||
                !reply.tags.some(t => t[0] === 'e' && t[1] === event.id) ||
                !reply.tags.some(t => t[0] === 'p' && t[1] === event.pubkey)) return;
            const data = JSON.parse(crypto.nip44.decrypt(reply.content, conversationKey));
            if (data.result_type !== method) throw new Error();
            if (data.error) {
              const codes = { UNAUTHORIZED: 'wallet_permission_denied', RESTRICTED: 'wallet_permission_denied',
                NOT_IMPLEMENTED: 'wallet_method_unsupported', UNSUPPORTED_ENCRYPTION: 'wallet_encryption_unsupported', INTERNAL: 'wallet_internal_error',
                RATE_LIMITED: 'wallet_rate_limited' };
              const code = Object.hasOwn(codes, data.error.code) ? codes[data.error.code] : 'wallet_request_failed';
              return finish(new NwcError(code, method));
            }
            finish(null, data.result);
          } catch { finish(new NwcError('wallet_response_invalid', method)); }
        };
        try {
          event = crypto.finalizeEvent({ kind: 23194, created_at: Math.floor(Date.now() / 1000),
            tags: [['p', connection.pubkey], ['encryption', 'nip44_v2']],
            content: crypto.nip44.encrypt(JSON.stringify({ method, params: {} }), conversationKey) }, key);
          subscription = event.id;
          socket.send(JSON.stringify(['REQ', subscription, { kinds: [23195], authors: [connection.pubkey], '#e': [event.id] }]));
          socket.send(JSON.stringify(['EVENT', event]));
        } catch { finish(new NwcError('relay_transport_failed', method)); }
      });
      const info = await request('get_info');
      if (!Array.isArray(info?.methods) || !info.methods.includes('get_balance'))
        throw new NwcError('wallet_method_unsupported', 'get_info');
      const result = await request('get_balance');
      if (!Number.isSafeInteger(result?.balance) || result.balance < 0)
        throw new NwcError('wallet_response_invalid', 'get_balance');
      return { connected: true, balance_msats: String(result.balance),
        balance_sats: String(BigInt(result.balance) / 1000n) };
    } finally {
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        try { socket.close(); } catch { /* best effort */ }
      }
      key.fill(0);
      conversationKey.fill(0);
    }
  };
}
