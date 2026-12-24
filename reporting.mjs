import { STAGES } from './growth.mjs';

// All timestamps in the existing CRM are epoch milliseconds. End date is inclusive UTC.
export function reportRange(params = new URLSearchParams()) {
  const parse = key => {
    const value = params.get(key);
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new RangeError('Use YYYY-MM-DD dates');
    const ms = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== value) throw new RangeError('Invalid calendar date');
    return ms;
  };
  const start = parse('from'), end = parse('to');
  if (start !== null && end !== null && start > end) throw new RangeError('Start date must not follow end date');
  return { from: params.get('from') || null, to: params.get('to') || null,
    filtered: start !== null || end !== null, lower: start ?? -8640000000000000, upper: end === null ? 8640000000000000 : end + 86400000 };
}
export function buildReport(db, range = reportRange()) {
  db.exec('BEGIN');
  try { return snapshotReport(db, range); } finally { db.exec('ROLLBACK'); }
}
function snapshotReport(db, range) {
  const {lower,upper,filtered,from,to}=range;
  const rows=(sql,...args)=>db.prepare(sql).all(...args);
  const scoped=(sql)=>rows(sql,lower,upper);
  const count=table=>db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n;
  const stagesFound=scoped('SELECT stage, COUNT(*) AS count, COUNT(amount_minor) AS valued, SUM(amount_minor) AS amount_minor FROM opportunities WHERE created_at>=? AND created_at<? GROUP BY stage');
  const stages=STAGES.map(stage=>stagesFound.find(r=>r.stage===stage) ?? {stage,count:0,valued:0,amount_minor:null});
  const total=stages.reduce((n,r)=>n+r.count,0), won=stages.find(r=>r.stage==='won').count, lost=stages.find(r=>r.stage==='lost').count;
  const bookings=scoped('SELECT state,COUNT(*) AS count FROM bookings WHERE created_at>=? AND created_at<? GROUP BY state ORDER BY state');
  const bookingDays=scoped("SELECT strftime('%Y-%m-%d',created_at/1000,'unixepoch') AS day,COUNT(*) AS count FROM bookings WHERE created_at>=? AND created_at<? GROUP BY day ORDER BY day");
  const exits=scoped('SELECT from_stage, COUNT(DISTINCT opportunity_id) AS count FROM opportunity_history WHERE happened_at>=? AND happened_at<? AND from_stage IS NOT NULL AND from_stage<>to_stage GROUP BY from_stage');
  const conversions=scoped('SELECT from_stage,to_stage,COUNT(DISTINCT opportunity_id) AS count FROM opportunity_history WHERE happened_at>=? AND happened_at<? AND from_stage IS NOT NULL AND from_stage<>to_stage GROUP BY from_stage,to_stage ORDER BY from_stage,to_stage').map(r=>({...r,denominator:exits.find(e=>e.from_stage===r.from_stage).count}));
  const forwardConversions=STAGES.slice(0,4).map((stage,index)=>{
    const next=STAGES[index+1];
    const row=db.prepare(`WITH entered AS (
      SELECT opportunity_id,MIN(happened_at) AS first_entry FROM opportunity_history
      WHERE happened_at>=? AND happened_at<? AND to_stage=? AND (from_stage IS NULL OR from_stage<>to_stage)
      GROUP BY opportunity_id
    ) SELECT COUNT(*) AS entered,COUNT(CASE WHEN EXISTS(
      SELECT 1 FROM opportunity_history h WHERE h.opportunity_id=entered.opportunity_id
      AND h.from_stage=? AND h.to_stage=? AND h.happened_at>=entered.first_entry AND h.happened_at<?
    ) THEN 1 END) AS converted FROM entered`).get(lower,upper,stage,stage,next,upper);
    return {from_stage:stage,to_stage:next,...row,rate:row.entered?row.converted/row.entered:null};
  });
  const closedEvents=scoped("SELECT to_stage AS stage,COUNT(DISTINCT opportunity_id) AS count FROM opportunity_history WHERE happened_at>=? AND happened_at<? AND to_stage IN ('won','lost') AND (from_stage IS NULL OR from_stage<>to_stage) GROUP BY to_stage ORDER BY to_stage");
  const bookingEmail=scoped("SELECT state, COUNT(*) AS count FROM notification_jobs WHERE channel='email' AND due_at>=? AND due_at<? GROUP BY state ORDER BY state");
  const billingEmail=scoped('SELECT mode,state,COUNT(*) AS count FROM billing_notice_jobs WHERE created_at>=? AND created_at<? GROUP BY mode,state ORDER BY mode,state');
  const extended=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='marketing_campaigns'").get();
  const source=extended?'campaign_drafts d LEFT JOIN marketing_campaigns m ON m.id=d.id':'campaign_drafts d';
  const status=extended?'COALESCE(m.status,d.state)':'d.state';
  const campaigns=scoped(`SELECT ${status} AS state,COUNT(*) AS count,COALESCE(SUM((SELECT COUNT(*) FROM campaign_candidates c WHERE c.campaign_id=d.id)),0) AS candidates FROM ${source} WHERE d.created_at>=? AND d.created_at<? GROUP BY ${status} ORDER BY ${status}`);
  const campaignDetails=scoped(`SELECT d.title,${status} AS state,COUNT(c.contact_id) AS candidates FROM ${source} LEFT JOIN campaign_candidates c ON c.campaign_id=d.id WHERE d.created_at>=? AND d.created_at<? GROUP BY d.id,d.title,${status} ORDER BY d.created_at DESC,d.id`);
  return {range:{from,to}, contacts:filtered?null:count('contacts'), contactsAllTime:count('contacts'), stages,total,open:total-won-lost,won,lost,closed:won+lost,winRate:won+lost?won/(won+lost):null,
    bookings,bookingDays,bookingCount:bookings.reduce((n,r)=>n+r.count,0),conversions,forwardConversions,closedEvents,bookingEmail,billingEmail,campaigns,campaignDetails,
    limitations:['Contacts have no creation date; filtered contact count unavailable.',
    'Opportunity counts and GBP amounts are current states of opportunities created in the selected period, not historical balances or close-date revenue.',
    'Conversion rows are distinct recorded opportunities moving between stages in the period; denominator is distinct opportunities exiting the source stage. Repeat moves to different destinations can overlap.',
    'Forward conversion uses recorded entrants and later direct moves to the next stage within the period. Closed event counts are distinct opportunities entering won or lost; historical monetary values were not recorded.',
    'Booking counts use creation date and current state. Booking email jobs use scheduled due date; billing jobs use creation date and their current recorded outcome, not delivery dates.',
    'Campaign statuses reflect the current state. Candidate counts cover static selections only and exclude dynamic Smart List membership. Marketing Statistics shows attributed sends. Delivery and engagement require provider evidence. Revenue attribution is unavailable.']};
}
