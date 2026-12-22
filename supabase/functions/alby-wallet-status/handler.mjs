import { NwcError, parseConnection } from './nwc.mjs';

export function createHandler({ env, readWallet, fetcher = fetch }) {
  const json = (body, status = 200) => Response.json(body, { status,
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  return async req => {
    if (req.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    if (new URL(req.url).search) return json({ error: 'invalid_query' }, 400);
    const bearer = req.headers.get('Authorization');
    if (!bearer || !/^Bearer \S+$/i.test(bearer)) return json({ error: 'authentication_required' }, 401);
    let stage = 'authentication';
    try {
      const base = env('SUPABASE_URL'), apiKey = env('SUPABASE_ANON_KEY');
      if (!base || !apiKey) return json({ error: 'server_configuration_missing' }, 503);
      const headers = { apikey: apiKey, Authorization: bearer };
      const get = url => fetcher(url, { headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
      const response = await get(`${base}/auth/v1/user`);
      if (!response.ok) return json({ error: response.status >= 500 ? 'auth_unavailable' : 'invalid_session' }, response.status >= 500 ? 503 : 401);
      const user = await response.json();
      if (typeof user?.id !== 'string' || !user.id) return json({ error: 'invalid_session' }, 401);
      stage = 'admin-check';
      const query = new URLSearchParams({ select: 'user_id', user_id: `eq.${user.id}`, limit: '1' });
      const adminResponse = await get(`${base}/rest/v1/admin_users?${query}`);
      if (!adminResponse.ok) return json({ error: 'admin_check_failed' }, 503);
      const admins = await adminResponse.json();
      if (!Array.isArray(admins)) return json({ error: 'admin_check_failed' }, 503);
      if (!admins.some(row => row?.user_id === user.id)) return json({ error: 'admin_required' }, 403);
      stage = 'configuration';
      const connection = parseConnection(env('ALBY_NWC_URL'), env('ALBY_NWC_ALLOWED_RELAY'));
      stage = 'wallet';
      const result = await readWallet(connection);
      return json({ success: true, ...result, checked_at: new Date().toISOString() });
    } catch (error) {
      if (error instanceof NwcError) return json({ success: false, error: error.code, stage: error.stage },
        error.stage === 'configuration' ? 503 : error.code.endsWith('_timeout') ? 504 : 502);
      return json({ success: false, error: 'request_failed', stage }, 502);
    }
  };
}
