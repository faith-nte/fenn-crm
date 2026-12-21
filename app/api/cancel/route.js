import {database} from '../../../lib/db.mjs';
import {calendar} from '../../../lib/google.mjs';
import {cancel,Conflict,Pending} from '../../../lib/booking.mjs';
import {InputError} from '../../../lib/rules.mjs';
export async function POST(req){try{const b=await req.json();return Response.json(await cancel(database(),calendar,String(b.id),String(b.token)))}catch(e){const status=e instanceof InputError||e instanceof SyntaxError?400:e instanceof Conflict?409:e instanceof Pending?202:503;return Response.json({message:status===503?'Cancellation unavailable. Contact Fenn Digital.':e instanceof SyntaxError?'Invalid request.':e.message},{status})}}
