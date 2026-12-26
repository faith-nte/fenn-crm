// Public route serving and authenticated, script-free archive previews.
import {verifiedWidget} from './form-definitions.mjs';
import {clickPath,reviewLinks,routeClick} from './legacy-clicks.mjs';
import {approvedHosts,renderJourney,routeReview} from './funnel-pages.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {pathToFileURL} from 'node:url';

const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function catalog(directory,env={}){
  const {groups,publicRoutes}=JSON.parse(readFileSync(join(directory,'routes.json'),'utf8'));
  const widgets=new Set((env.FENN_VERIFIED_TARGETS||"").split(",").filter(Boolean));
  const native=approvedHosts(publicRoutes,env.FENN_NATIVE_HOSTS,env.FENN_VERIFIED_TARGETS);
  const clicks=env.FENN_REVIEWED_CLICKS==='1'
    ?reviewLinks(JSON.parse(readFileSync(join(directory,'reviewed-clicks.json'),'utf8')),publicRoutes)
    :null;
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
    if(!routes||!Object.hasOwn(routes,path))return null;
    return native.has(host)?renderJourney(host,path):read(routes[path]);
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
    return '<!doctype html><html lang="en-GB"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Landing pages · Fenn CRM</title><link rel="stylesheet" href="/styles.css"><body class="admin-body"><main class="landing-catalog"><a href="/admin/">← Back to CRM</a> · <a href="/admin/forms">Forms and bookings</a> · <a href="/admin/landing-candidate">Review native drafts</a><h1>Landing pages</h1><p>Private previews · '+groups.length+' groups · '+pages.size+' pages. Forms, scripts and payments are disabled in previews.</p><div>'+sections.join('')+'</div></main></body></html>';
  }
  function candidate(host,path){
    if(!host&&!path)return routeReview(publicRoutes);
    return Object.hasOwn(publicRoutes,host)&&Object.hasOwn(publicRoutes[host],path)?renderJourney(host,path,true):null;
  }
  return {index,preview,publicPage,candidate,native,clicks,widgets};
}
export function landingServer(site){
  return createServer((req,res)=>{
    if(!['GET','HEAD'].includes(req.method))return res.writeHead(405).end();
    const host=(req.headers.host||'').split(':')[0].toLowerCase();
    const path=req.url.split('?')[0].replace(/\/+$/,'')||'/';
    if(['localhost','127.0.0.1'].includes(host)&&path==='/health')return res.end('OK');
    try{
      if(host==='crm.fenn.digital'&&path.startsWith('/widget/form/')){
        const target=verifiedWidget(path,site.widgets);
        if(!target)return res.writeHead(404).end('Form unavailable.');
        return res.writeHead(302,{'Location':'https://work.fenn.digital'+target,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}).end();
      }
      if(site.clicks&&host==='crm.fenn.digital'&&path===clickPath)return routeClick(site.clicks,req.url,res);
      if(site.native.has(host)){
        res.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        if(path==='/forms.css')return res.writeHead(200,{'Content-Type':'text/css'}).end(readFileSync(new URL('./public/forms.css',import.meta.url)));
      }
      const html=site.publicPage(host,path);
      // Never forward provider query data or claim that visiting a URL changed consent.
      if(html!=null&&site.native.has(host)&&host==='bye.fenn.digital')
        return res.writeHead(302,{'Location':'https://work.fenn.digital/unsubscribe','Cache-Control':'no-store','Referrer-Policy':'no-referrer'}).end();
      if(html==null)return res.writeHead(404).end('Page not found');
      res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}).end(html);
    }catch{res.writeHead(503).end('Page unavailable')}
  });
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  landingServer(catalog(process.env.FENN_LANDING_DATA,process.env)).listen(Number(process.env.FENN_LANDING_PORT||4320),'127.0.0.1');
}
