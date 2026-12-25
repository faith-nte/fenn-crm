import {randomBytes,createHash} from 'node:crypto';
import {atomic} from './store.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
export function migrateUnsubscribe(db){
  db.exec('CREATE TABLE IF NOT EXISTS marketing_links(token_hash TEXT PRIMARY KEY,address_hash TEXT NOT NULL,issued INTEGER NOT NULL,used INTEGER)');
}
export function marketingLink(db,env,email){
  const origin=env.CRM_URL;
  if(env.CRM_UNSUBSCRIBE_VERIFIED!=='1'||!origin||new URL(origin).protocol!=='https:'||new URL(origin).origin!==origin)
    throw Error('Verify the public unsubscribe route before marketing delivery.');
  const token=randomBytes(32).toString('hex');
  db.prepare('INSERT INTO marketing_links VALUES(?,?,?,NULL)').run(hash(token),hash(email.trim().toLowerCase()),Date.now());
  return origin+'/unsubscribe?t='+token;
}
function withdraw(db,token){
  return atomic(db,()=>{
    const key=hash(token),link=db.prepare('SELECT * FROM marketing_links WHERE token_hash=?').get(key);
    if(!link)return false;
    if(link.used!==null)return true;
    const now=Date.now();
    db.prepare('INSERT OR IGNORE INTO marketing_email_suppressions VALUES(?,?)').run(link.address_hash,now);
    // Never withdraw consent for an address substituted after this email was sent.
    const update=db.prepare("UPDATE marketing_permissions SET permitted=0,recorded_at=?,evidence='Email unsubscribe' WHERE contact_id=? AND permitted=1");
    for(const c of db.prepare("SELECT id,email FROM contacts WHERE email IS NOT NULL").iterate()){
      if(hash(c.email.trim().toLowerCase())===link.address_hash)update.run(now,c.id);
    }
    db.prepare('UPDATE marketing_links SET used=? WHERE token_hash=?').run(now,key);
    return true;
  });
}
export async function unsubscribe(db,url,req,res){
  const token=url.searchParams.get('t');
  function page(status,content){
    res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fenn Digital email preferences</title><main><h1>Fenn Digital</h1>'+content+'</main></html>');
  }
  if(!/^[0-9a-f]{64}$/.test(token||''))return page(400,'Invalid link.');
  if(req.method==='GET')return page(200,'<form method="post"><button name="List-Unsubscribe" value="One-Click">Unsubscribe from marketing emails</button></form>');
  if(req.method!=='POST')return page(405,'Unsupported request.');
  const type=(req.headers['content-type']||'').split(';')[0].trim();
  if(!['application/x-www-form-urlencoded','multipart/form-data'].includes(type))return page(415,'Unsupported form.');
  let size=0;
  const chunks=[];
  for await(const chunk of req){
    size+=chunk.length;
    if(size>4096)return page(413,'Form too large.');
    chunks.push(chunk);
  }
  let form;
  try{form=await new Response(Buffer.concat(chunks),{headers:{'Content-Type':req.headers['content-type']}}).formData()}
  catch{return page(400,'Invalid form.')}
  if(form.get('List-Unsubscribe')!=='One-Click'||!withdraw(db,token))return page(400,'Invalid request.');
  return page(200,'<p>You have unsubscribed from marketing emails.</p>');
}
