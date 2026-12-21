import {createHmac,timingSafeEqual} from 'node:crypto';
export class InputError extends Error{}
export function validSlot(value,now=new Date()){
 const t=new Date(value);
 if(!Number.isFinite(+t)||+t<=+now||+t>+now+30*86400000||+t%1800000!==0) return false;
 const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(t).map(x=>[x.type,x.value]));
 return !['Sat','Sun'].includes(p.weekday)&&Number(p.hour)>=9&&Number(p.hour)<17;
}
export function validateBooking(b,now=new Date()){
 if(!b||typeof b!=='object') throw new InputError('Invalid booking');
 const name=k=>typeof b[k]==='string'?b[k].trim():'';
 const x={first_name:name('first_name'),last_name:name('last_name'),email:name('email').toLowerCase(),phone:name('phone'),reason:name('reason'),start_at:name('start_at'),request_id:name('request_id')};
 if(!x.first_name||x.first_name.length>100||!x.last_name||x.last_name.length>100||x.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x.email)||/[\r\n]/.test(x.email)||!/^\+[1-9]\d{7,14}$/.test(x.phone)||!x.reason||x.reason.length>1000||!validSlot(x.start_at,now)||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x.request_id)) throw new InputError('Check details, international phone and appointment time.');
 return {...x,start_at:new Date(x.start_at).toISOString(),end_at:new Date(+new Date(x.start_at)+1800000).toISOString()};
}
export function proposedSlots(now=new Date()){
 let result=[];for(let t=Math.ceil((+now+1)/1800000)*1800000;t<+now+7*86400000;t+=1800000) if(validSlot(t,now)) result.push(new Date(t).toISOString());
 return result;
}
export function notificationSchedule(start,now=new Date()){
 return [['confirmation',+now],['reminder_24h',+new Date(start)-24*3600000],['reminder_1h',+new Date(start)-3600000],['reminder_15m',+new Date(start)-900000]].filter(([kind,t])=>kind==='confirmation'||t>+now).map(([kind,t])=>({kind,due:new Date(t).toISOString()}));
}
function secret(){const v=process.env.BOOKING_SECRET;if(!v||v.length<32||v.startsWith('CHANGE_ME'))throw Error('BOOKING_SECRET not configured');return v}
export function manageToken(id){return createHmac('sha256',secret()).update('cancel:'+id).digest('hex')}
export function equal(a,b){const x=Buffer.from(String(a)),y=Buffer.from(String(b));return x.length===y.length&&timingSafeEqual(x,y)}
export function owner(req){const a=req.headers.get('authorization')||'';const user=process.env.ADMIN_USER,password=process.env.ADMIN_PASSWORD;if(!user||!password||password.length<20||password.startsWith('CHANGE_ME')||!a.startsWith('Basic '))return false;return equal(Buffer.from(a.slice(6),'base64').toString(),user+':'+password)}
