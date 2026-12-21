import {database} from '../../../lib/db.mjs';
import {calendar} from '../../../lib/google.mjs';
import {availableSlots} from '../../../lib/booking.mjs';
export const dynamic='force-dynamic';
export async function GET(){try{return Response.json({slots:await availableSlots(database(),calendar)},{headers:{'Cache-Control':'no-store'}})}catch{return Response.json({message:'Availability unavailable.'},{status:503})}}
