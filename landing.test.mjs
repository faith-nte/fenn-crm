import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {catalog} from './landing.mjs';
test('private preview and public host mapping stay separate',t=>{
 const d=mkdtempSync(join(tmpdir(),'landing-'));
 t.after(()=>rmSync(d,{recursive:true,force:true}));
 mkdirSync(join(d,'pages'));
 const group={name:'A & B',host:'example.invalid',slug:'ab',pages:[{name:'Home',asset:'a.html',path:'/home',id:'a'}]};
 let alias='alias-ab.html';
 const write=()=>writeFileSync(join(d,'routes.json'),JSON.stringify({groups:[group],publicRoutes:{'example.invalid':{'/home':'a.html','/':alias}}}));
 write();
 const html='<a href="/home">Next</a>';
 writeFileSync(join(d,'pages/a.html'),html);
 writeFileSync(join(d,'pages/alias-ab.html'),'Alias');
 const a=catalog(d);
 assert.equal(a.publicPage(group.host,'/'),'Alias');
 assert.equal(a.preview('ab/alias-ab.html'),null);
 assert.match(a.index(),/A &amp; B/);
 assert.equal(a.preview('ab/a.html'),'<a href="/admin/landing-pages/ab/a.html">Next</a>');
 assert.equal(a.publicPage(group.host,'/home'),html);
 assert.equal(a.publicPage('other.invalid','/home'),null);
 assert.equal(a.preview('../a.html'),null);
 alias='../secret.html';write();assert.throws(()=>catalog(d));
 alias='alias-ab.html';group.pages[0].asset='../a.html';write();assert.throws(()=>catalog(d));
});

import {landingServer} from './landing.mjs';
import {request} from 'node:http';
import {once} from 'node:events';
test('both old opt-out paths drop provider data, unknown routes stay closed',async t=>{
 const d=mkdtempSync(join(tmpdir(),'old-links-'));
 t.after(()=>rmSync(d,{recursive:true,force:true}));
 const host='bye.fenn.digital';
 writeFileSync(join(d,'routes.json'),JSON.stringify({groups:[],publicRoutes:{[host]:{'/':'a.html','/unsubscribe':'a.html'}}}));
 const server=landingServer(catalog(d,{FENN_NATIVE_HOSTS:host,FENN_VERIFIED_TARGETS:'/unsubscribe'}));
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const get=(path,method='GET')=>new Promise((resolve,reject)=>{
   const req=request({host:'127.0.0.1',port:server.address().port,path,method,headers:{Host:host}},res=>{res.resume();resolve(res)});
   req.on('error',reject);req.end();
 });
 for(const p of ['/?contact=private','/unsubscribe?email=private','/unsubscribe/']){
   const res=await get(p);
   assert.equal(res.statusCode,302);
   assert.equal(res.headers.location,'https://work.fenn.digital/unsubscribe');
   assert.equal(res.headers['referrer-policy'],'no-referrer');
 }
 assert.equal((await get('/other')).statusCode,404);
 assert.equal((await get('/unsubscribe','POST')).statusCode,405);
});

import {clickPath,reviewLinks} from './legacy-clicks.mjs';
test('legacy tracker uses exact private mappings and never turns other links into opt-outs',async t=>{
 const d=mkdtempSync(join(tmpdir(),'legacy-'));
 t.after(()=>rmSync(d,{recursive:true,force:true}));
 const host='crm.fenn.digital',base='https://'+host+clickPath;
 const routes={'meet.fenn.digital':{'/demo':'demo.html'}};
 writeFileSync(join(d,'routes.json'),JSON.stringify({groups:[],publicRoutes:routes}));
 const rows=[{url:base+'?token=fake-opt',destination:'https://work.fenn.digital/unsubscribe'},
             {url:base+'?token=fake-demo',destination:'https://meet.fenn.digital/demo'}];
 const map=reviewLinks(rows,routes,true);
 assert.throws(()=>reviewLinks([...rows,rows[0]],routes,true));
 for(const destination of ['https://example.invalid','https://work.fenn.digital/admin','https://meet.fenn.digital/demo?x=private'])
   assert.throws(()=>reviewLinks([{...rows[0],destination}],routes,true));
 const env={FENN_REVIEWED_CLICKS:'1'};
 assert.equal(catalog(d).clicks,null);
 assert.throws(()=>catalog(d,env));
 const privateFile=JSON.stringify([...map].map(([digest,destination])=>({digest,destination})));
 assert.doesNotMatch(privateFile,/fake-|token=/);
 writeFileSync(join(d,'reviewed-clicks.json'),privateFile);
 const server=landingServer(catalog(d,env));
 server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
 const get=(suffix,domain=host)=>new Promise((resolve,reject)=>{
   const req=request({host:'127.0.0.1',port:server.address().port,path:clickPath+suffix,headers:{Host:domain}},res=>{
     let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body}));
   });req.on('error',reject);req.end();
 });
 for(const row of rows){
   const r=await get(new URL(row.url).search);
   assert.equal(r.status,302);assert.equal(r.headers.location,row.destination);
   assert.equal(r.headers['referrer-policy'],'no-referrer');
 }
 const unknown=await get('?token=fake-opt&other=private');
 assert.equal(unknown.status,404);assert.equal(unknown.headers.location,undefined);
 assert.doesNotMatch(unknown.body,/fake-|private/);
 assert.match(unknown.body,/preferences have not changed/);
 assert.equal((await get('?token=fake-opt','meet.fenn.digital')).status,404);
});
