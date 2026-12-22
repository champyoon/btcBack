import { createEdgePayout } from '../../../server/payout/handler.mjs';

const origins=new Set(['https://btcback.kr','https://www.btcback.kr']);
const allowed=['authorization','apikey','content-type','x-client-info'];
const limit=2048;

// Bound streamed requests even without a Content-Length header.
async function boundedBody(req) {
  if (!req.body || Number(req.headers.get('content-length'))>limit) return null;
  const reader=req.body.getReader();
  const bytes=new Uint8Array(limit);
  let size=0;
  try {
    while (true) {
      const {value,done}=await reader.read();
      if (done) return bytes.slice(0,size);
      if (value.length+size>limit) {
        await reader.cancel();
        return null;
      }
      bytes.set(value,size);
      size+=value.length;
    }
  } finally { reader.releaseLock(); }
}

export function createEndpoint(env,request=fetch) {
  const payout=createEdgePayout(env,request);
  return async req=>{
    const origin=req.headers.get('origin');
    const headers=new Headers({'Cache-Control':'no-store','Vary':'Origin','X-Content-Type-Options':'nosniff'});
    const fail=(status,error)=>Response.json({error},{status,headers});
    if (!origins.has(origin)) return fail(403,'origin_denied');
    headers.set('Access-Control-Allow-Origin',origin);
    headers.set('Access-Control-Allow-Methods','POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers',allowed.join(', '));
    if (req.method==='OPTIONS') {
      const requested=req.headers.get('access-control-request-headers') || '';
      if (req.headers.get('access-control-request-method')!=='POST' ||
          requested.split(',').some(h=>h.trim() && !allowed.includes(h.trim().toLowerCase())))
        return fail(403,'preflight_denied');
      return new Response(null,{status:204,headers});
    }
    if (req.method!=='POST') return fail(405,'method_not_allowed');
    const auth=req.headers.get('authorization');
    if (!auth || auth.length>8192 || !/^Bearer [^\s,]+$/i.test(auth)) return fail(401,'authentication_required');
    if (new URL(req.url).search) return fail(400,'invalid_request');
    if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')
      return fail(415,'json_required');
    try {
      const body=await boundedBody(req);
      if (!body) return fail(413,'body_limit');
      const result=await payout(new Request(req.url,{method:'POST',headers:{Authorization:auth},body}));
      headers.set('Content-Type','application/json');
      return new Response(result.body,{status:result.status,headers});
    } catch { return fail(503,'payout_unavailable'); }
  };
}
