import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {createAccessVerifier} from './access-login.mjs';
const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const other=generateKeyPairSync('rsa',{modulusLength:2048});
const issuer='https://example.cloudflareaccess.com',audience='crm',email='owner@example.com';
const time=1700000000000;
const claims={iss:issuer,aud:[audience],email,sub:'owner-sub',exp:time/1000+600,nbf:time/1000-1};
const b64=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
function token(over={},head={},key=privateKey){const body=b64({alg:'RS256',kid:'k',...head})+'.'+b64({...claims,...over}); return body+'.'+sign('RSA-SHA256',Buffer.from(body),key).toString('base64url');}
const validator=createAccessVerifier({issuer,audience,email,now:()=>time,fetcher:async()=>({ok:true,json:async()=>({keys:[{...publicKey.export({format:'jwk'}),kid:'k',alg:'RS256',use:'sig'}]})})});
for(const [name,value,expected] of [['valid',token(),true],['missing',undefined,false],['forged signature',token({}, {},other.privateKey),false],['wrong owner',token({email:'other@example.com'}),false],['wrong app',token({aud:['other']}),false],['wrong issuer',token({iss:'https://other.example'}),false],['expired',token({exp:time/1000-1}),false],['not yet valid',token({nbf:time/1000+1}),false],['bad alg',token({}, {alg:'none'}),false],['unknown key',token({}, {kid:'bad'}),false],['malformed','junk',false]]) test(name,async()=>assert.equal(await validator(value),expected));
test('key fetch failure denies',async()=>{const v=createAccessVerifier({issuer,audience,email,now:()=>time,fetcher:async()=>{throw Error('offline')}}); assert.equal(await v(token()),false);});
