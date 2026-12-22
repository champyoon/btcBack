import { finalizeEvent, verifyEvent, nip44 } from 'nostr-tools';

const singleTag = (tags,key,value) => {
  const matches=tags.filter(tag=>tag[0]===key);
  return matches.length===1 && matches[0][1]===value;
};

export function createNwcTransport({pubkey,relay},key,Socket,allowedMethods) {
  const shared=nip44.getConversationKey(key,pubkey);
  function sign(method,params) {
    if (!allowedMethods.includes(method)) throw Error('method_denied');
    return finalizeEvent({kind:23194,created_at:Math.floor(Date.now()/1000),
      tags:[['p',pubkey],['encryption','nip44_v2'],['expiration',String(Math.floor(Date.now()/1000)+60)]],
      content:nip44.encrypt(JSON.stringify({method,params}),shared)},key);
  }
  // One signed request, one subscription, never reconnect or republish.
  function exchange(method,event,signal,beforePublish) {
    signal.throwIfAborted();
    return new Promise((resolve,reject)=>{
      let socket,done=false;
      const fail=()=>finish(null);
      function finish(result) {
        if (done) return;
        done=true;
        signal.removeEventListener('abort',fail);
        if (socket) {
          socket.onopen=socket.onmessage=socket.onclose=null;
          socket.onerror=()=>{};
          try { socket.close(); } catch { /* already disconnected */ }
        }
        if (result) resolve(result);
        else reject(Error('wallet_unverified'));
      }
      signal.addEventListener('abort',fail,{once:true});
      try {
        socket=new Socket(relay);
        socket.onclose=socket.onerror=fail;
        socket.onopen=()=>{
          try {
            socket.send(JSON.stringify(['REQ',event.id,{kinds:[23195],authors:[pubkey],'#e':[event.id]}]));
            signal.throwIfAborted();
            if (done || (beforePublish && !beforePublish())) return fail();
            socket.send(JSON.stringify(['EVENT',event]));
          } catch { fail(); }
        };
        socket.onmessage=({data})=>{
          try {
            if (typeof data!=='string' || data.length>65536) return fail();
            const [type,id,reply]=JSON.parse(data);
            if (type==='AUTH' || type==='CLOSED' || (type==='OK' && id===event.id && reply===false)) return fail();
            if (type!=='EVENT' || id!==event.id) return;
            if (reply.kind!==23195 || reply.pubkey!==pubkey || !verifyEvent(reply) ||
                !singleTag(reply.tags,'e',event.id) || !singleTag(reply.tags,'p',event.pubkey)) return fail();
            const body=JSON.parse(nip44.decrypt(reply.content,shared));
            if (body.result_type!==method || body.error!=null || !body.result || typeof body.result!=='object') return fail();
            finish(body.result);
          } catch { fail(); }
        };
      } catch { fail(); }
    });
  }
  const call=(method,params,signal)=>exchange(method,sign(method,params),signal);
  return {sign,exchange,call,dispose:()=>shared.fill(0)};
}
