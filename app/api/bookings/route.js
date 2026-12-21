import {database} from '../../../lib/db.mjs';
import {calendar} from '../../../lib/google.mjs';
import {book,Conflict,Pending} from '../../../lib/booking.mjs';
import {InputError} from '../../../lib/rules.mjs';
export async function POST(req){try{const b=await req.json();const result=await book(database(),calendar,b);return Response.json({...result,message:'Booking confirmed. Confirmation will be sent to your email and phone.'},{status:201})}catch(e){const status=e instanceof InputError||e instanceof SyntaxError?400:e instanceof Conflict?409:e instanceof Pending?202:503;return Response.json({status:status===202?'pending':'error',message:status===503?'Booking unavailable. Contact Fenn Digital.':e instanceof SyntaxError?'Invalid request.':e.message},{status})}}
