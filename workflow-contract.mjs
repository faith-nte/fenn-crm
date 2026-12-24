import { createHmac,timingSafeEqual } from 'node:crypto';

const types=new Set(['opportunity.created','opportunity.stage_changed']);
function secret(key){if(typeof key!=='string'||key.length<32)throw Error('Signing key required');return key}
function data(value){
 if(!value||typeof value!=='object'||!types.has(value.eventType)||value.schemaVersion!==1||typeof value.opportunityId!=='string'||!Number.isSafeInteger(value.version)||value.version<1||!['new','qualified','consultation','proposal','won','lost'].includes(value.stage))throw Error('Invalid event');
 return {schemaVersion:1,eventType:value.eventType,opportunityId:value.opportunityId,stage:value.stage,version:value.version};
}
export function signEvent(row,key,timestamp=Date.now()){
 if(!row||typeof row.id!=='string'||!Number.isSafeInteger(timestamp))throw Error('Invalid event metadata');
 const payload=data(JSON.parse(row.payload));
 const body=JSON.stringify({eventId:row.id,sentAt:timestamp,...payload});
 const signature=createHmac('sha256',secret(key)).update(body).digest('hex');
 return {body,signature};
}
export function verifyEvent(body,signature,key,at=Date.now()){
 if(typeof body!=='string'||body.length>10000||typeof signature!=='string'||!/^[0-9a-f]{64}$/.test(signature))throw Error('Invalid signature');
 const actual=createHmac('sha256',secret(key)).update(body).digest();
 if(!timingSafeEqual(actual,Buffer.from(signature,'hex')))throw Error('Invalid signature');
 const parsed=JSON.parse(body);if(typeof parsed.eventId!=='string'||!Number.isSafeInteger(parsed.sentAt)||Math.abs(at-parsed.sentAt)>300000)throw Error('Expired or invalid event');
 return {eventId:parsed.eventId,sentAt:parsed.sentAt,...data(parsed)};
}
export function receiveOnce(db,event,key,at=Date.now()){
 const parsed=verifyEvent(event.body,event.signature,key,at);
 db.exec('CREATE TABLE IF NOT EXISTS growth_received_events(event_id TEXT PRIMARY KEY,received_at INTEGER NOT NULL)');
 const result=db.prepare('INSERT OR IGNORE INTO growth_received_events VALUES(?,?)').run(parsed.eventId,at);
 return {duplicate:result.changes===0,eventId:parsed.eventId};
}
