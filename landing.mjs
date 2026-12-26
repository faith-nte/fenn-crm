// Public route serving and authenticated, script-free archive previews.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';

const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function catalog(directory){
  const {groups,publicRoutes}=JSON.parse(readFileSync(join(directory,'routes.json'),'utf8'));
  const pages=new Map();
  for(const group of groups){
    if(!/^[a-z0-9-]+$/.test(group.slug))throw Error('Invalid group');
    for(const page of group.pages){
      if(!/^[A-Za-z0-9_-]+\.html$/.test(page.asset))throw Error('Invalid page');
      pages.set(group.slug+'/'+page.asset,{group,page});
    }
  }
  const assets=new Set([...pages.values()].map(({page})=>page.asset));
  for(const routes of Object.values(publicRoutes)){
    for(const asset of Object.values(routes)){
      if(typeof asset!=='string'||!/^[A-Za-z0-9_-]+\.html$/.test(asset))throw Error('Invalid route asset');
      assets.add(asset);
    }
  }
  function read(asset){
    if(!assets.has(asset))return null;
    return readFileSync(join(directory,'pages',asset),'utf8');
  }
  function publicPage(host,path){
    const routes=Object.hasOwn(publicRoutes,host)&&publicRoutes[host];
    return routes&&Object.hasOwn(routes,path)?read(routes[path]):null;
  }
  function preview(key){
    const entry=pages.get(key);
    if(!entry)return null;
    const {page,group}=entry;
    return read(page.asset).replace(/(href\s*=\s*)(["'])([^"']+)\2/gi,(link,attr,q,href)=>{
      if(href.startsWith('#'))return link;
      let url;
      try{url=new URL(href,'https://'+(group.host||'preview.invalid')+page.path)}catch{return link}
      const target=[...pages].find(([,v])=>url.hostname==='sites.leadconnectorhq.com'
        ?url.pathname==='/preview/'+v.page.id
        :v.group===group&&url.hostname===(group.host||'preview.invalid')&&url.pathname===v.page.path);
      return target?attr+q+'/admin/landing-pages/'+target[0]+q:link;
    });
  }
  function index(){
    const sections=groups.map(g=>'<section><h2>'+escape(g.name)+'</h2><small>'+escape(g.host||'No assigned domain')+'</small>'+
      (g.pages.length?'<ol>'+g.pages.map(p=>'<li><a href="/admin/landing-pages/'+g.slug+'/'+p.asset+'">'+escape(p.name)+'</a></li>').join('')+'</ol>':'<p>No steps in source</p>')+'</section>');
    return '<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Landing pages · Fenn CRM</title><link rel="stylesheet" href="/styles.css"><body class="admin-body"><main class="landing-catalog"><a href="/admin/">← Back to CRM</a><h1>Landing pages</h1><p>Private previews · '+groups.length+' groups · '+pages.size+' pages. Forms, scripts and payments are disabled in previews.</p><div>'+sections.join('')+'</div></main></body></html>';
  }
  return {index,preview,publicPage};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const site=catalog(process.env.FENN_LANDING_DATA);
  createServer((req,res)=>{
    if(!['GET','HEAD'].includes(req.method))return res.writeHead(405).end();
    const host=(req.headers.host||'').split(':')[0].toLowerCase();
    const path=req.url.split('?')[0].replace(/\/+$/,'')||'/';
    if(['localhost','127.0.0.1'].includes(host)&&path==='/health')return res.end('OK');
    try{
      const html=site.publicPage(host,path);
      if(html==null)return res.writeHead(404).end('Page not found');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}).end(html);
    }catch{res.writeHead(503).end('Page unavailable')}
  }).listen(Number(process.env.FENN_LANDING_PORT||4320),'127.0.0.1');
}
