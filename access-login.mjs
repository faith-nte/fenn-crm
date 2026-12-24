import { createPublicKey, verify } from 'node:crypto';
const part = /^[A-Za-z0-9_-]+$/;
export function createAccessVerifier({issuer,audience,email,fetcher=fetch,now=()=>Date.now()}){
  let keys=new Map(), expires=0, lastFetch=-Infinity, pending;
  async function refresh(){
    if(pending) return pending;
    lastFetch=now();
    pending=(async()=>{
      const response=await fetcher(issuer+'/cdn-cgi/access/certs',{redirect:'error',signal:AbortSignal.timeout(5000)});
      if(!response.ok) throw Error('Access keys unavailable');
      const data=await response.json();
      if(!Array.isArray(data.keys)) throw Error('Invalid Access keys');
      const next=new Map();
      for(const jwk of data.keys){
        if(jwk.kty==='RSA' && typeof jwk.kid==='string' && (!jwk.alg || jwk.alg==='RS256') && (!jwk.use || jwk.use==='sig')) next.set(jwk.kid,createPublicKey({key:jwk,format:'jwk'}));
      }
      if(!next.size) throw Error('No Access keys');
      keys=next; expires=now()+300000;
    })();
    try { await pending; } finally { pending=undefined; }
  }
  return async function validate(token){
    try{
      if(typeof token!=='string'||token.length>16000) return false;
      const p=token.split('.');
      if(p.length!==3||p.some(v=>!part.test(v))) return false;
      const h=JSON.parse(Buffer.from(p[0],'base64url').toString());
      const c=JSON.parse(Buffer.from(p[1],'base64url').toString());
      const t=now()/1000;
      if(h.alg!=='RS256'||typeof h.kid!=='string'||c.iss!==issuer||!Array.isArray(c.aud)||!c.aud.includes(audience)||!Number.isFinite(c.exp)||c.exp<=t||(c.nbf!==undefined&&(!Number.isFinite(c.nbf)||c.nbf>t))||typeof c.email!=='string'||c.email.toLowerCase()!==email.toLowerCase()||typeof c.sub!=='string'||!c.sub) return false;
      if(now()>=expires||(!keys.has(h.kid)&&now()-lastFetch>=30000)) await refresh();
      const key=keys.get(h.kid);
      return !!key&&verify('RSA-SHA256',Buffer.from(p[0]+'.'+p[1]),key,Buffer.from(p[2],'base64url'));
    }catch{return false;}
  };
}
