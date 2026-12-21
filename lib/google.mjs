let cached;
async function accessToken(){
 if(cached&&Date.now()<cached.expiry)return cached.token;
 const fields={client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,refresh_token:process.env.GOOGLE_REFRESH_TOKEN,grant_type:'refresh_token'};
 if(Object.values(fields).some(x=>!x))throw Error('Google OAuth not configured');
 const r=await fetch('https://oauth2.googleapis.com/token',{method:'POST',body:new URLSearchParams(fields),signal:AbortSignal.timeout(15000)});
 if(!r.ok)throw Error('Google token refresh failed: '+r.status);
 const b=await r.json();cached={token:b.access_token,expiry:Date.now()+Math.max(0,b.expires_in-60)*1000};return cached.token;
}
export async function google(path,{method='GET',body,allow=[]}={}){
 const token=await accessToken();
 const r=await fetch('https://www.googleapis.com'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
 if(!r.ok&&!allow.includes(r.status))throw Error('Google API response '+r.status);
 return {status:r.status,data:r.status===204?{}:await r.json().catch(()=>({}))};
}
const cal=()=>encodeURIComponent(process.env.GOOGLE_CALENDAR_ID||'primary');
export const calendar={
 async busy(start,end){const id=process.env.GOOGLE_CALENDAR_ID||'primary';const {data}=await google('/calendar/v3/freeBusy',{method:'POST',body:{timeMin:start,timeMax:end,items:[{id}]}});const c=data.calendars?.[id];if(!c||c.errors?.length)throw Error('Unable to read calendar');return c.busy||[]},
 async create(a){const id=a.id.replaceAll('-','');const path='/calendar/v3/calendars/'+cal()+'/events';const result=await google(path+'?conferenceDataVersion=1',{method:'POST',allow:[409],body:{id,summary:'Fenn Digital consultation',start:{dateTime:a.start_at},end:{dateTime:a.end_at},conferenceData:{createRequest:{requestId:id,conferenceSolutionKey:{type:'hangoutsMeet'}}}}});return result.status===409?(await google(path+'/'+id)).data:result.data},
 async remove(eventId){await google('/calendar/v3/calendars/'+cal()+'/events/'+encodeURIComponent(eventId),{method:'DELETE',allow:[404,410]})}
};
export async function sendGmail({to,subject,body}){
 if(/[\r\n]/.test(to+subject))throw Error('Invalid mail header');
 const from=process.env.GOOGLE_SENDER_EMAIL;if(!from||/[\r\n]/.test(from))throw Error('Sender not configured');
 const raw=Buffer.from('From: '+from+'\r\nTo: '+to+'\r\nSubject: '+subject+'\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n'+body).toString('base64url');
 const {data}=await google('/gmail/v1/users/me/messages/send',{method:'POST',body:{raw}});return data.id;
}
