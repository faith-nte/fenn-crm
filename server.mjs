import {workflowReview} from './published-workflows.mjs';
import {templateInbox} from './service-import.mjs';
import {studio} from './funnel-studio.mjs';
import {assetStore} from './form-assets.mjs';
import {nativeForms} from './native-forms.mjs';
import {services,serviceBooking,bookingAliases} from './booking-profiles.mjs';
import {catalog} from './landing.mjs';
import {billingCalendar} from './billing-calendar.mjs';
import {webcare,webcareReader} from './webcare.mjs';
import {smtpService,SmtpError,postmarkEvent} from './smtp.mjs';
import {unsubscribe,feedbackAuthorised,applyFeedback} from './marketing-unsubscribe.mjs';
import {migrateContacts,contactList,contactDetail,saveContact,archiveContact,listTags,tagAction} from './contact-management.mjs';
import {markConversationRead} from './conversations.mjs';
import {statistics} from './marketing-stats.mjs';
import {folders,organise} from './marketing-library.mjs';
import {smartLists,migrateCampaigns,runCampaigns,campaigns,campaignAction} from './marketing-campaigns.mjs';
import {migratePreferences,communicationAllowed,setPreferences} from './communication-policy.mjs';
import {sendGraphTest,migrateGraphs,graphHandlers,graphWorkspace,graphOperation,reconcileGraphFailures} from './workflow-graphs.mjs';
import {migrateOutbox,worker,receiveWebhook,replay,eventHistory,deadLetters} from './native-outbox.mjs';
import {definitions,saveDefinition,definitionAction} from './automation-definitions.mjs';
import {triggerDefinitions} from './marketing-automation.mjs';
import {migrateCrmAutomation,crmEventHandlers,crmTriggers,listCrmWorkflows,saveCrmWorkflow,changeCrmWorkflow,duplicateCrmWorkflow,testCrmWorkflow,approveCrmJob,crmAutomationHistory,crmJobReview,crmAutomationAlerts,runCrmAutomation} from './crm-automation.mjs';
import { buildReport, reportRange } from './reporting.mjs';
import {migrateBilling,billingService,stripeConfig,verifyStripeEvent} from './stripe-billing.mjs';
import {migrateBillingNotifications,billingNotificationService,billingNoticeConfig} from './billing-notifications.mjs';
import {templates,templateVersion,saveTemplate,duplicateTemplate,templateHistory,renderTemplate,sampleContext,variables,workflows,saveWorkflow,automationHistory,setBillingOverride,controlledTestSend} from './marketing-automation.mjs';
import {migrateSubscriptionEditor,subscriptionEditorService} from './subscription-editor.mjs';
import {migrateGrowth,createOpportunity,moveOpportunity,listOpportunities,pipelineReport,reportingSummary,campaignList,campaignDetail,createCampaignDraft,recordMarketingPermission} from './growth.mjs';
import { createAccessVerifier } from './access-login.mjs';
import { runNotifications, notificationSummary, snsSms } from './notifications.mjs';
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomic, openStore, defaultDataDir, defaultSchedule, setting, saveSetting, importArchive, importContacts, slug } from './store.mjs';
import { bookingService, bookingDays, scheduleFromInput, BookingError } from './calendar.mjs';
import { googleCalendar } from './google.mjs';
import { getConversation, listConversations } from './conversations.mjs';
import { listSubscriptions } from './subscriptions.mjs';
import { gmailProvider } from './gmail.mjs';
import { conversationMail } from './conversation-mail.mjs';

process.umask(0o077);
const port = Number(process.env.CRM_PORT ?? 4310);
const bind = process.env.CRM_BIND ?? '127.0.0.1';
const origin = new URL(process.env.CRM_URL ?? `http://localhost:${port}`).origin;
const landingPages = new URL(process.env.CRM_LANDING_PAGES_URL ?? 'http://localhost:4320/');
if (landingPages.username || landingPages.password || !(landingPages.protocol === 'https:' ||
    (landingPages.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(landingPages.hostname)))) {
  throw new Error('The landing pages URL must use HTTPS or point to a local preview.');
}
const demo = process.env.CRM_DEMO === '1';
if (bind !== '127.0.0.1' && (demo || !origin.startsWith('https://') || !process.env.CRM_ADMIN_PASSWORD)) {
  throw new Error('A non-loopback server needs an HTTPS public URL and an explicit admin password. Demo mode binds to loopback only.');
}
if (demo && !process.env.CRM_DATA_DIR) throw new Error('Demo mode needs a separate CRM_DATA_DIR for test contacts and bookings.');
const db = openStore();
const funnels=studio(db,process.env.FENN_LANDING_DATA);
migrateGrowth(db);
migrateBilling(db);
const billingConfig=stripeConfig();
migrateSubscriptionEditor(db);
const subscriptionEditor=subscriptionEditorService(db,{config:{...billingConfig,subscriptionWrites:process.env.STRIPE_ENABLE_SUBSCRIPTION_WRITES==='1'&&billingConfig.webhookConfigured}});
const billing=billingService(db,{config:billingConfig,origin,onSubscriptionEvent:subscriptionEditor.reconcileImported,onStripeEvent:(e,a)=>billingNotices.captureStripeEvent(e,a)});

function localSecret(filename) {
  const file = resolve(defaultDataDir, filename);
  try { writeFileSync(file, randomBytes(24).toString('base64url'), { flag:'wx', mode:0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(file, 'utf8').trim();
}

const adminPassword = process.env.CRM_ADMIN_PASSWORD || localSecret('admin-password');
const sha = (text) => createHash('sha256').update(text).digest();
const expectedAdmin = sha('admin:' + adminPassword);
const googleCredentials = {
  clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  redirect: origin + '/admin/google/callback',
};
const google = googleCalendar(db, googleCredentials, localSecret('calendar-encryption-key'));
const gmail = gmailProvider(db, googleCredentials, localSecret('gmail-encryption-key'));
const smtp = smtpService(db,{demo,inbox:gmail.mailbox});
const email = conversationMail(db, gmail, smtp);
migrateBillingNotifications(db);
migrateOutbox(db);
migrateCrmAutomation(db);
migrateCampaigns(db);
migratePreferences(db);
migrateGraphs(db);
migrateContacts(db);
const noticeLiveConfig=billingNoticeConfig();
const care=webcare(db,{config:webcareReader(billingConfig,noticeLiveConfig,demo?{}:process.env),mail:smtp,env:demo?{}:process.env});
if(!demo){
  const tickCare=()=>care.tick().catch(()=>console.warn('Webcare verification failed. Check Stripe and handover configuration.'));
  tickCare();
  setInterval(tickCare,30000).unref();
}
const events=worker(db,{maxAttempts:Number(process.env.CRM_EVENT_MAX_ATTEMPTS??5),handlers:graphHandlers(crmEventHandlers)});
function processEvents(){
  try { events.drain(); reconcileGraphFailures(db); } catch { console.warn('Native outbox unavailable. Check database health.'); }
}
processEvents();
setInterval(processEvents,2000).unref();
const billingNotices=billingNotificationService(db,{config:billingConfig,live:noticeLiveConfig,mail:smtp});
const calendarBilling=billingCalendar(db,{
  billing,config:billingConfig,notices:{...billingNotices,accountId:noticeLiveConfig.accountId},
  enabled:!demo&&(billingConfig.mode==='test'||process.env.CRM_ENABLE_BILLING_CALENDAR==='1'),
  chargeEnabled:billingConfig.mode==='test'||process.env.STRIPE_ENABLE_SUBSCRIPTION_WRITES==='1',
  allowed:(id,email)=>communicationAllowed(db,id,'email','transactional',email)
});
if(!demo)setInterval(()=>calendarBilling.tick().catch(()=>console.warn('Check billing calendar')),15000).unref();
if(!demo)setInterval(()=>billingNotices.tick().catch(()=>console.warn('Billing notification worker failed; will retry')),30000).unref();
async function verifyNotificationBooking(b) {
  if (db.prepare("SELECT 1 FROM booking_changes WHERE booking_id=?").get(b.id)) throw new Error("Booking change pending");
  const id=createHash('sha256').update('fenn-booking:'+b.id).digest('hex');
  const event=await google.getEvent(b.calendar,id);
  return Boolean(event && event.status!=='cancelled' && event.extendedProperties?.private?.fennCrmBookingId===b.id && Date.parse(event.start?.dateTime)===b.starts && Date.parse(event.end?.dateTime)===b.ends && event.attendees?.some(a=>a.email?.toLowerCase()===b.email.toLowerCase() && a.responseStatus!=='declined'));
}
const notificationOptions = { verifyBooking:verifyNotificationBooking, get email(){return !demo && process.env.CRM_NOTIFICATION_EMAIL === '1' && smtp.mailbox() ? smtp : undefined}, sms: !demo && process.env.CRM_NOTIFICATION_SMS === '1' ? snsSms({region:process.env.AWS_REGION || 'eu-north-1'}) : undefined };
let notificationTickRunning=false;
async function notificationTick() { if (notificationTickRunning) return; notificationTickRunning=true; try { await runNotifications(db,notificationOptions); } catch (error) { console.error('Notification worker failed:',error.code || error.name); } finally { notificationTickRunning=false; } }
if (!demo) setInterval(notificationTick,30000).unref();
// Separate gate: non-billing external delivery requires approved mailbox and individual job approval.
const crmAutomationOptions={campaignEnabled:!demo&&process.env.CRM_CAMPAIGN_EMAIL==='1',enabled:!demo&&process.env.CRM_AUTOMATION_EMAIL==='1',approvedMailbox:process.env.CRM_AUTOMATION_MAILBOX||'',mail:smtp,mailbox:smtp.mailbox,verifyBooking:verifyNotificationBooking};
function automationDeliveryReady(){
  const sender=smtp.mailbox();
  return !!sender&&crmAutomationOptions.enabled&&sender===crmAutomationOptions.approvedMailbox.trim().toLowerCase();
}
let crmAutomationRunning=false;
async function crmAutomationTick(){if(crmAutomationRunning)return;crmAutomationRunning=true;try{try{runCampaigns(db)}catch{console.warn('Campaign scheduling unavailable')}await runCrmAutomation(db,crmAutomationOptions)}catch{console.warn('CRM automation worker failed; will retry')}finally{crmAutomationRunning=false}}
setInterval(crmAutomationTick,demo?2000:30000).unref();

const bookingManagement = demo || process.env.CRM_BOOKING_MANAGEMENT === '1';
const bookings = bookingService(db, google, { demo, origin,
  managementKey: bookingManagement ? localSecret('booking-management-key') : null });
const profiles=JSON.parse(process.env.CRM_BOOKING_PROFILES||'{}');
if(!profiles||Array.isArray(profiles)||typeof profiles!=='object')throw Error('Invalid booking profiles');
const profile=url=>serviceBooking(url.searchParams.get('service'),getSchedule(),getConnection(),profiles,demo);
const getSchedule = () => setting(db, 'schedule', { ...defaultSchedule, enabled: demo });
const getConnection = () => setting(db, 'googleCalendars');
const attempts = new Map();

const accessLogin = process.env.CRM_ACCESS_LOGIN === '1' && origin === 'https://work.fenn.digital';
const validateAccess = createAccessVerifier({issuer:'https://old-hall-e756.cloudflareaccess.com',audience:'c3b00330f5ec33fbfb3b4635ef84ff985f221e6d8a764adba5260d13ddff011f',email:'info@m.fenn.digital'});
let accessVerifiedLogged=false;
async function auth(request, response) {
  if (accessLogin) {
    const local = ['127.0.0.1','::ffff:127.0.0.1','::1'].includes(request.socket.remoteAddress);
    const jwt = request.headers['cf-access-jwt-assertion'];
    if (local && jwt && await validateAccess(jwt)) {
      if (!accessVerifiedLogged) { console.log('Cloudflare owner authentication verified'); accessVerifiedLogged=true; }
      return true;
    }
    const localHost = ['127.0.0.1:'+port,'localhost:'+port].includes(request.headers.host);
    if (!local || jwt || !localHost) {
      response.writeHead(403, {'Content-Type':'text/plain; charset=utf-8'}).end('Cloudflare Access authentication required.');
      return false;
    }
  }

  const raw = request.headers.authorization;
  const supplied = raw?.startsWith('Basic ') ? Buffer.from(raw.slice(6), 'base64') : Buffer.alloc(0);
  if (timingSafeEqual(expectedAdmin, sha(supplied))) return true;
  response.setHeader('WWW-Authenticate', 'Basic realm="Fenn Digital CRM", charset="UTF-8"');
  response.writeHead(401, { 'Content-Type':'text/plain; charset=utf-8' }).end('Sign in to Fenn Digital CRM.');
  return false;
}

function json(response, data, status = 200) {
  response.writeHead(status, { 'Content-Type':'application/json; charset=utf-8' }).end(JSON.stringify(data));
}

async function input(request, maximum = 16_384) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new BookingError(415, 'Send a JSON request.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw new BookingError(413, 'That request is too large.');
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') throw new Error('Expected object');
    return parsed;
  } catch { throw new BookingError(400, 'The request does not contain valid JSON.'); }
}

function maxAttempts(request) {
  const cutoff = Date.now() - 60_000;
  for (const [ip, entry] of attempts) if (entry.first < cutoff) attempts.delete(ip);
  const ip = request.socket.remoteAddress ?? '';
  const entry = attempts.get(ip) ?? { count:0, first:Date.now() };
  if (++entry.count > 25) throw new BookingError(429, 'Too many booking attempts. Please wait a minute.');
  attempts.set(ip, entry);
}

function staticFile(response, file, type) {
  response.writeHead(200, { 'Content-Type':type }).end(readFileSync(new URL('./public/' + file, import.meta.url)));
}

function redirect(response, target) { response.writeHead(302, { Location:target }).end(); }
const protectedPath = (path) => path === '/admin' || path.startsWith('/admin/');
const bookingPaths = new Set(['/book', '/book/' + slug, '/widget/bookings/' + slug]);

const formsHandler=nativeForms(db,{origin,demo,assets:demo?null:assetStore(db,process.env),enabled:process.env.CRM_PUBLIC_FORMS,limit:maxAttempts,
  bookingReady:name=>{
    const {schedule,connection}=serviceBooking(name,getSchedule(),getConnection(),profiles);
    return schedule.enabled&&Boolean(connection)&&google.connected();
  }});
const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control','no-store');
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('Referrer-Policy','no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'");
  const url = new URL(request.url, origin);
  const path = url.pathname;
  const method = request.method;
  try {
    if(path==='/unsubscribe')return await unsubscribe(db,url,request,response,maxAttempts);
    if (protectedPath(path) && !await auth(request, response)) return;
    if(path==='/form-assets.js'&&method==='GET')return staticFile(response,'form-assets.js','text/javascript; charset=utf-8');
    if(path==='/forms.css'&&method==='GET')return staticFile(response,'forms.css','text/css; charset=utf-8');
    if(path==='/admin/forms'||path.startsWith('/admin/forms/')||path.startsWith('/forms/'))return await formsHandler(request,response,url);
    if (method === 'POST' && request.headers.origin && request.headers.origin !== origin &&
      !(bind === '127.0.0.1' && request.headers.origin === `http://127.0.0.1:${port}`)) {
      throw new BookingError(403, 'Open the form from the CRM’s own address.');
    }
    if(method==='GET'){
      if(path==='/admin/funnels/preview'){
        const html=funnels.preview(url.searchParams.get('key'));
        return response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);
      }
      if(path==='/admin/funnels')return staticFile(response,'funnels.html','text/html; charset=utf-8');
      if(path==='/admin/funnels.js')return staticFile(response,'funnels.js','text/javascript; charset=utf-8');
      if(path==='/admin/funnels.css')return staticFile(response,'funnels.css','text/css; charset=utf-8');
      if(path==='/admin/api/automation/source-review')return json(response,workflowReview(db));
      if(path==='/admin/api/funnels')return json(response,funnels.list());
    }
    if(path==='/admin/api/funnels'&&method==='POST'){
      if(request.headers.origin!==origin)throw new BookingError(403,'Open the editor on this site.');
      return json(response,funnels.save(await input(request,131072)));
    }
    if(path==='/admin/api/marketing/source-templates'){
      if(method==='GET')return json(response,templateInbox(db));
      if(method!=='POST'||request.headers.origin!==origin)throw new BookingError(403,'Open on this site.');
      const bundle=await input(request,4194304);
      try{return json(response,templateInbox(db,bundle))}catch{throw new BookingError(400,'Invalid import or conflicting source template. No changes were made.')}
    }
    if(path==='/smtp/brevo'&&method==='POST'){
      if(demo||!feedbackAuthorised(request.headers.authorization,process.env.CRM_BREVO_FEEDBACK_KEY))
        throw new BookingError(403,'Event rejected.');
      if(!applyFeedback(db,await input(request,262144)))throw new BookingError(400,'Invalid feedback.');
      return json(response,{ok:true});
    }
    if(path==='/smtp/postmark'&&method==='POST'){
      try{postmarkEvent(db,request.headers.authorization,await input(request,262144))}
      catch(e){if(e instanceof SmtpError)throw new BookingError(403,'Event rejected.');throw e}
      return json(response,{ok:true});
    }
    if(path==='/admin/api/developer/email'){
      if(method==='GET')return json(response,smtp.status());
      if(method!=='POST'||!request.headers.origin)throw new BookingError(403,'Owner origin required.');
      maxAttempts(request);
      const data=await input(request);
      try{
        if(data.action==='save')return json(response,smtp.save(data));
        if(data.action==='disconnect'&&data.confirmation==='DISCONNECT')return json(response,smtp.disconnect());
        if(data.action==='verify')return json(response,await smtp.verify());
        if(data.action==='test')return json(response,await smtp.ownerTest(data));
        throw new BookingError(400,'Unknown SMTP action.');
      }catch(e){
        if(e instanceof SmtpError)throw new BookingError(400,e.message);
        throw e;
      }
    }
    if(path==='/automation/webhook' && method==='POST'){
      const chunks=[];
      let size=0;
      for await(const chunk of request){
        size+=chunk.length;
        if(size>4096)throw new BookingError(413,'Event too large');
        chunks.push(chunk);
      }
      try {
        const accepted=receiveWebhook(db,Buffer.concat(chunks),request.headers['x-event-signature'],
          request.headers['x-event-timestamp'],{key:process.env.CRM_EVENT_WEBHOOK_KEY,scope:process.env.CRM_EVENT_WEBHOOK_SCOPE});
        return json(response,accepted,accepted.duplicate?200:202);
      } catch(error) {
        if(error.code==='ERR_SQLITE_ERROR')throw new BookingError(503,'Event storage unavailable');
        throw new BookingError(403,'Event rejected');
      }
    }
    if(path==='/stripe/webhook'&&method==='POST'){
  
      const chunks=[];let bytes=0;for await(const chunk of request){bytes+=chunk.length;if(bytes>1048576)throw new BookingError(413,'Payload too large');chunks.push(chunk)}
      const raw=Buffer.concat(chunks),signature=request.headers['stripe-signature'];
      if(noticeLiveConfig.webhookConfigured){
        let liveSignature=false;
        try{liveSignature=verifyStripeEvent(raw,signature,noticeLiveConfig.webhookSecret).livemode;}catch{}
        if(liveSignature){try{return json(response,await billingNotices.liveWebhook(raw,signature));}catch{throw new BookingError(503,'Live billing notification unavailable; retry later');}}
      }
      if(!billingConfig.webhookConfigured)throw new BookingError(503,'Stripe webhook not configured');
      try{verifyStripeEvent(raw,signature,billingConfig.webhookSecret)}catch{throw new BookingError(400,'Invalid Stripe signature');}
      try{return json(response,await billing.webhook(raw,signature))}catch{throw new BookingError(503,'Stripe reconciliation unavailable; retry later');}
    }
    if (method === 'GET') {
      if(path==='/billing-return')return staticFile(response,'billing-return.html','text/html; charset=utf-8');
      if(path==='/admin/api/billing/status')return json(response,await billing.status());
      if(path==='/admin/api/billing/notifications')return json(response,billingNotices.status());
      if(path==='/admin/api/marketing/templates')return json(response,{templates:templates(db,url.searchParams.get('archived')==='1'),folders:folders(db),variables});
      if(path==='/admin/api/marketing/statistics'){
        try{return json(response,statistics(db,Object.fromEntries(url.searchParams)))}
        catch(e){throw new BookingError(400,e.code?'Statistics unavailable':e.message)}
      }
      if(path==='/admin/api/marketing/campaigns')return json(response,campaigns(db));
      if(path==='/admin/api/marketing/template-history'){try{return json(response,templateHistory(db,url.searchParams.get('id')))}catch(e){throw new BookingError(400,e.message)}}
      if(path==='/admin/api/marketing/preview'){try{const v=url.searchParams.get('version');return json(response,renderTemplate(templateVersion(db,url.searchParams.get('id'),v?Number(v):null),sampleContext))}catch(e){throw new BookingError(400,e.message)}}
      if(path==='/admin/api/automation/graphs')return json(response,graphWorkspace(db,url.searchParams.get('id')));
      if(path==='/admin/api/automation/definitions'){
        const data=definitions(db,triggerDefinitions);return json(response,{...data,triggers:[...data.triggers,...crmTriggers.map(id=>({id,label:({'contact.created':'New contact created','opportunity.created':'New enquiry / opportunity','opportunity.stage_changed':'Opportunity stage changed','appointment.booked':'Appointment booked','appointment.rescheduled':'Appointment rescheduled','appointment.cancelled':'Appointment cancelled'})[id],name:id}))],jobs:crmAutomationHistory(db),alerts:crmAutomationAlerts(db).failedJobCount,campaignEnabled:crmAutomationOptions.campaignEnabled,deliveryEnabled:automationDeliveryReady()});
      }
      if(path==='/admin/api/automation/workflows')return json(response,workflows(db));
      if(path==='/admin/api/automation/webcare')return json(response,care.history());
      if(path==='/admin/api/automation/events')return json(response,eventHistory(db,url.searchParams.get('id')));
      if(path==='/admin/api/automation/dead-letters')return json(response,deadLetters(db,Number(url.searchParams.get('after'))||0));
      if(path==='/admin/api/automation/crm-workflows')return json(response,{workflows:listCrmWorkflows(db),triggers:crmTriggers,deliveryEnabled:automationDeliveryReady()});
      if(path==='/admin/api/automation/crm-jobs')return json(response,crmAutomationHistory(db));
      if(path==='/admin/api/automation/crm-alerts')return json(response,crmAutomationAlerts(db));
      if(path==='/admin/api/automation/crm-job-review'){try{return json(response,crmJobReview(db,url.searchParams.get('id')))}catch{throw new BookingError(404,'Email job not found')}}

      if(path==='/admin/api/automation/history')return json(response,automationHistory(db));
      if(path==='/admin/api/billing/calendar')return json(response,calendarBilling.list());
      if(path==='/admin/api/billing/records')return json(response,billing.list());

      if(path==='/admin/api/growth/opportunities')return json(response,listOpportunities(db));
      if(path==='/admin/api/growth/report')return json(response,pipelineReport(db));
    if(path==='/admin/api/growth/report-summary'){let range;try{range=reportRange(url.searchParams)}catch(e){throw new BookingError(400,e.message)}return json(response,buildReport(db,range));}
    if(path==='/admin/api/growth/campaigns')return json(response,campaignList(db));
    if(path==='/admin/api/growth/campaign'){try{return json(response,campaignDetail(db,url.searchParams.get('id')))}catch{throw new BookingError(400,'Invalid draft');}}

      if (path === '/') return redirect(response, '/admin/');
      if (path === '/admin') return redirect(response, '/admin/');
      if (['/admin/','/admin/developer','/admin/calendar','/admin/conversations','/admin/payments','/admin/pipeline','/admin/marketing','/admin/automation'].includes(path)) return staticFile(response, 'admin.html','text/html; charset=utf-8');
      if(path==='/admin/landing-candidate'&&process.env.FENN_LANDING_DATA){
        const html=catalog(process.env.FENN_LANDING_DATA).candidate(url.searchParams.get('host'),url.searchParams.get('path'));
        if(!html)throw new BookingError(404,'Route needs review.');
        return response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);
      }
      if (path === '/admin/landing-pages'||path.startsWith('/admin/landing-pages/')) {
        if (!process.env.FENN_LANDING_DATA) {
          if (landingPages.protocol==='https:') return redirect(response, landingPages.href);
          return response.writeHead(503).end('Landing page archive unavailable.');
        }
        const archive=catalog(process.env.FENN_LANDING_DATA);
        const key=path.slice('/admin/landing-pages/'.length);
        const html=key?archive.preview(key):archive.index();
        if(!html)return response.writeHead(404).end('Preview not found');
        response.setHeader('X-Robots-Tag','noindex, nofollow');
        if(key)response.setHeader('Content-Security-Policy',"sandbox; default-src 'none'; style-src 'unsafe-inline' https:; img-src https: data:; font-src https: data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
        return response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(html);
      }
      if (bookingPaths.has(path)||(/^\/(?:book|widget\/bookings)\/[^/]+$/.test(path)&&(services.has(path.split('/').at(-1))||bookingAliases.has(path.split('/').at(-1))))) return staticFile(response, 'booking.html','text/html; charset=utf-8');
      if (path === '/health') return json(response, { ok:true });
      if (['/styles.css','/booking.js','/admin.js','/workflow-builder.js','/workflow-builder.css','/workflow-flow.js','/workflow-flow.css','/marketing-stats.js','/marketing-campaigns.js','/contact-workspace.js'].includes(path)) return staticFile(response, path.slice(1), path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8');

      if (path === '/admin/google/connect') return redirect(response, google.startAuthorization());
      if (path === '/admin/gmail/connect') return redirect(response, gmail.startAuthorization());
      if (path === '/admin/google/callback') {
        const state = url.searchParams.get('state');
        if (state?.startsWith('gmail.')) {
          try {
            await gmail.finishAuthorization(state, url.searchParams.get('code'));
            return redirect(response, '/admin/conversations?gmail=connected');
          } catch (error) {
            if (!(error instanceof BookingError)) throw error;
            return redirect(response, '/admin/conversations?gmail=failed');
          }
        }
        try {
          await google.finishAuthorization(state, url.searchParams.get('code'));
          return redirect(response, '/admin/calendar?google=connected');
        } catch (error) {
          if (!(error instanceof BookingError)) throw error;
          return redirect(response, '/admin/calendar?google=failed');
        }
      }
      if (path === '/admin/api/settings') return json(response, {
        schedule:getSchedule(), connection:getConnection(), configured:google.configured, connected:google.connected(), demo, slug,
      });
      if (path === '/admin/api/google-calendars') return json(response, await google.list());
      if (path === '/admin/api/subscriptions') return json(response, subscriptionEditor.overlayImported(listSubscriptions(db)));
      if (path === '/admin/api/email/settings') return json(response, { configured:gmail.configured, mailbox:gmail.mailbox(), gmailName:await gmail.displayName(), smtp:smtp.status() });
      if (path === '/admin/api/email/reply') return json(response, await email.reply(
        url.searchParams.get('contact') ?? '', url.searchParams.get('conversation') ?? '', url.searchParams.get('message') ?? '',
      ));
      if (path === '/admin/api/notifications') return json(response, { jobs:notificationSummary(db), emailEnabled:Boolean(notificationOptions.email), smsEnabled:Boolean(notificationOptions.sms) });
      if (path === '/admin/api/appointments') return json(response, db.prepare(
        "SELECT id,name,email,notes,starts,ends,state FROM bookings WHERE state <> 'released' ORDER BY starts DESC LIMIT 250").all());
      if (path === '/admin/api/conversations' || path.startsWith('/admin/api/conversations/')) {
        const offset = Math.min(100_000, Math.max(0, Number.parseInt(url.searchParams.get('offset'), 10) || 0));
        if (path === '/admin/api/conversations') {
          const search = (url.searchParams.get('q') ?? '').trim().toLowerCase().slice(0, 200);
          return json(response, listConversations(db, search, url.searchParams.get('contact') ?? '', offset));
        }
        const thread = getConversation(db, path.slice('/admin/api/conversations/'.length), offset);
        if (!thread) throw new BookingError(404, 'Conversation not found.');
        return json(response, {...thread,emailAllowed:communicationAllowed(db,thread.contact.id,'email')});
      }
      if(path==='/admin/api/contact-lists')return json(response,smartLists(db));
      if(path==='/admin/api/contact-tags')return json(response,listTags(db));
      if(path==='/admin/api/contacts')return json(response,contactList(db,{q:url.searchParams.get('q'),offset:url.searchParams.get('offset'),tag:url.searchParams.get('tag'),listId:url.searchParams.get('listId'),archived:url.searchParams.get('archived')==='1'}));
      if(path.startsWith('/admin/api/contacts/')){
        try{return json(response,contactDetail(db,decodeURIComponent(path.split('/').at(-1))))}catch(e){throw new BookingError(404,'Contact not found or profile unavailable')}
      }
      if (path === '/api/booking') {
        const {schedule,connection} = profile(url);
        const ready = schedule.enabled && (demo || (google.connected() && Boolean(connection)));
        return json(response, { title:schedule.title, timeZone:schedule.timezone,
          duration:schedule.duration, days:ready ? bookingDays(schedule) : [], ready, demo });
      }
      if (path === '/api/availability') {
        const {schedule,connection} = profile(url);
        if (!schedule.enabled || (!demo && (!google.connected() || !connection))) {
          throw new BookingError(503, 'Online booking is currently unavailable.');
        }
        return json(response, await bookings.availability(url.searchParams.get('date') ?? '', schedule, connection));
      }
    }
    if (method === 'POST') {
      if(path==='/admin/api/automation/graphs'){
        if(!request.headers.origin)throw new BookingError(403,'Owner origin required');
        try{
          const payload=await input(request);
          if(payload.operation==='send_test_email')return json(response,await sendGraphTest(db,payload,{enabled:automationDeliveryReady(),mail:smtp}));
          const result=graphOperation(db,payload);
          if(payload.operation==='test')result.testDeliveryEnabled=automationDeliveryReady();
          return json(response,result);
        }catch(e){throw new BookingError(400,e.message)}
      }
      if(path==='/admin/api/contact-preferences'){
        if(!request.headers.origin)throw new BookingError(403,'Owner origin required');
        const payload=await input(request);try{return json(response,atomic(db,()=>setPreferences(db,payload.id,payload,'owner')))}catch(e){throw new BookingError(400,e.message)}
      }
      if(path==='/admin/api/automation/replay'){
        if(request.headers.origin!==origin)throw new BookingError(403,'Owner origin required');
        const payload=await input(request,1024);
        try{return json(response,replay(db,payload),202)}
        catch{throw new BookingError(409,'Review the failed event and its replay count.')}
      }
      if(path.startsWith('/admin/api/automation/crm-')){
        if(!request.headers.origin)throw new BookingError(403,'Open automation from the CRM itself.');
        const payload=await input(request);
        try{
         if(path.endsWith('/crm-workflows'))return json(response,saveCrmWorkflow(db,payload));
         if(path.endsWith('/crm-status'))return json(response,changeCrmWorkflow(db,payload));
         if(path.endsWith('/crm-duplicate'))return json(response,duplicateCrmWorkflow(db,payload.id));
         if(path.endsWith('/crm-test'))return json(response,testCrmWorkflow(db,payload.id,payload.syntheticStage));
         if(path.endsWith('/crm-approve')){
          if(!demo&&!crmAutomationOptions.campaignEnabled&&db.prepare("SELECT 1 FROM crm_automation_jobs WHERE id=? AND trigger='marketing.step'").get(payload.id))throw Error('Campaign delivery is disabled');
          if(!demo&&!automationDeliveryReady())throw Error('CRM delivery blocked. Check SMTP in Developer Settings and the approved sender.');
          return json(response,approveCrmJob(db,payload));
         }
        }catch(e){throw new BookingError(400,e.message)}
        throw new BookingError(404,'Unknown CRM automation action.');
      }
      if(['/admin/api/contacts','/admin/api/contact-tags','/admin/api/contact-archive','/admin/api/conversation-read'].includes(path)){
        if(!request.headers.origin)throw new BookingError(403,'Open the CRM to change contact records.');
        const payload=await input(request,64000);
        try{
          if(path.endsWith('/contacts'))return json(response,saveContact(db,payload));
          if(path.endsWith('/contact-tags'))return json(response,tagAction(db,payload));
          if(path.endsWith('/contact-archive'))return json(response,archiveContact(db,payload));
          return json(response,markConversationRead(db,payload));
        }catch(e){throw new BookingError(400,e.code?'Check the contact and refresh before retrying':e.message)}
      }
      if(['/admin/api/marketing/library','/admin/api/marketing/campaigns'].includes(path)){
        if(!request.headers.origin)throw new BookingError(403,'Owner origin required');
        const payload=await input(request,512000);
        try{return json(response,path.endsWith('/library')?organise(db,payload):campaignAction(db,payload))}
        catch(e){throw new BookingError(400,e.code?'Check your selection and refresh before retrying':e.message)}
      }
      if(['/admin/api/marketing/templates','/admin/api/marketing/duplicate','/admin/api/marketing/test','/admin/api/automation/workflows','/admin/api/automation/definitions','/admin/api/automation/action'].includes(path)){
        if(!request.headers.origin)throw new BookingError(403,'Open the CRM to change marketing and automation settings.');
        const payload=await input(request,64000);
        try{
          if(path.endsWith('/templates'))return json(response,saveTemplate(db,payload),201);
          if(path.endsWith('/duplicate'))return json(response,duplicateTemplate(db,payload.id),201);
          if(path.endsWith('/workflows'))return json(response,saveWorkflow(db,payload));
          if(path.endsWith('/definitions')){
           if(crmTriggers.includes(payload.trigger))return json(response,saveCrmWorkflow(db,{...payload,expectedVersion:payload.expectedRevision,stage:payload.stage||null,timing:payload.crmTiming||'immediate',offsetMs:(payload.delaySeconds||0)*1000}));
           return json(response,saveDefinition(db,payload,triggerDefinitions));
          }
          if(path.endsWith('/automation/action')){
           const w=listCrmWorkflows(db).find(x=>x.id===payload.id);
           if(w){
            if(w.version!==payload.expectedRevision)throw Error('Automation changed; refresh before editing');
            if(payload.operation==='test'){const r=testCrmWorkflow(db,w.id,payload.syntheticStage);return json(response,{...r,conditionMet:r.conditionMatches,delaySeconds:r.offsetMs/1000})}
            if(payload.operation==='duplicate')return json(response,duplicateCrmWorkflow(db,w.id));
            return json(response,changeCrmWorkflow(db,{id:w.id,expectedVersion:w.version,status:({activate:'active',pause:'paused',archive:'archived'})[payload.operation]}));
           }
           return json(response,definitionAction(db,payload,{render:id=>renderTemplate(templateVersion(db,id),sampleContext)}));
          }
          return json(response,await controlledTestSend(db,payload,{mail:smtp,owner:process.env.CRM_SMTP_OWNER,enabled:!demo&&process.env.CRM_MARKETING_TEST_EMAIL==='1',recipient:process.env.CRM_MARKETING_TEST_RECIPIENT||''}));
        }catch(e){throw new BookingError(400,e.message)}
      }
      if(path==='/admin/api/billing/subscription-editor'){
        if(!request.headers.origin)throw new BookingError(403,'Open billing from the CRM itself.');
        const payload=await input(request);
        try {
          if(payload.operation==='inspect')return json(response,await subscriptionEditor.inspect(payload.source,payload.id));
          if(payload.operation==='preview')return json(response,await subscriptionEditor.preview(payload));
          if(payload.operation==='apply')return json(response,await subscriptionEditor.apply(payload));
          throw new Error('Invalid subscription editor operation.');
        }catch(e){throw new BookingError(400,e.message);}
      }
      if(path==='/admin/api/billing/calendar'){
        if(!request.headers.origin)throw new BookingError(403,'Open billing from the CRM itself.');
        const payload=await input(request);
        try{return json(response,await calendarBilling.change(payload))}
        catch(e){throw new BookingError(400,e.message)}
      }
      if(path==='/admin/api/billing/draft'||path==='/admin/api/billing/action'){
        if(!request.headers.origin)throw new BookingError(403,'Open billing from the CRM itself.');
        const payload=await input(request);
        try{
          if(path.endsWith('/draft')){
            db.exec('BEGIN IMMEDIATE');
            try{
              const existing=db.prepare('SELECT id FROM stripe_billing_records WHERE id=?').get(payload.id);
              const override=existing?db.prepare('SELECT template_id FROM billing_template_overrides WHERE record_id=?').get(payload.id):null;
              if(existing&&(override?.template_id||'')!==(payload.templateId||''))throw Error('Draft template selection conflicts with the saved draft.');
              const draft=billing.draft(payload);
              setBillingOverride(db,draft.id,payload.templateId);
              db.exec('COMMIT');return json(response,draft,201);
            }catch(e){db.exec('ROLLBACK');throw e}
          }
          if(payload.operation==='send')throw new Error('Invoice email uses the SMTP billing workflow. Check Automation for delivery status.');
          const result=await billing.action(payload.id,payload.operation,payload.confirmation);
          billingNotices.captureAction(result,payload.operation);return json(response,result);
        }
        catch(e){throw new BookingError(400,e.message);}
      }

      if(path==='/admin/api/growth/campaigns'||path==='/admin/api/growth/permission'){
      if(!request.headers.origin)throw new BookingError(403,'Owner origin required');
      const payload=await input(request);
      try{
        if(path.endsWith('/permission')){recordMarketingPermission(db,payload.contactId,payload.permitted,payload.evidence);return json(response,{ok:true});}
        const draft=createCampaignDraft(db,payload);return json(response,campaignDetail(db,draft.id),201);
      }catch{throw new BookingError(400,'Invalid campaign or permission evidence');}
    }
    if(path==='/admin/api/growth/opportunities'||path==='/admin/api/growth/move'){
        const payload=await input(request);
        try{return json(response,path.endsWith('/move')?moveOpportunity(db,payload):createOpportunity(db,payload),path.endsWith('/move')?200:201);}catch{throw new BookingError(400,'Invalid or conflicting opportunity. Refresh and check the fields.');}
      }
      if (path === '/admin/api/email/send') return json(response, await email.send(await input(request, 160_000)), 201);
      if (path === '/admin/api/email/sync') {
        const { conversationId } = await input(request);
        return json(response, await email.sync(conversationId ?? ''));
      }
      if (path === '/admin/api/import-archive') return json(response, importArchive(db));
      if (path === '/admin/api/import') {
        const data = await input(request, 8_000_000);
        try { return json(response, importContacts(db, data)); }
        catch (error) {
          if (!error.code) throw new BookingError(400, error.message);
          throw error;
        }
      }
      if (path === '/admin/api/settings') {
        const schedule = scheduleFromInput(await input(request), getSchedule());
        if (schedule.enabled && !demo && (!google.connected() || !getConnection())) {
          throw new BookingError(400, 'Connect Google Calendar and save your calendar choices before enabling booking.');
        }
        saveSetting(db, 'schedule', schedule);
        return json(response, schedule);
      }
      if (path === '/admin/api/google-calendars') {
        const payload = await input(request);
        const calendars = await google.list();
        if (!calendars.some((item) => item.id === payload.target && item.writable) ||
          !Array.isArray(payload.conflicts) || payload.conflicts.length > 49 ||
          payload.conflicts.some((id) => !calendars.some((item) => item.id === id))) {
          throw new BookingError(400, 'Choose a writable booking calendar and valid conflict calendars.');
        }
        const connection = { target:payload.target, conflicts:[...new Set(payload.conflicts)] };
        await google.busy(connection, Date.now(), Date.now() + 60_000);
        saveSetting(db, 'googleCalendars', connection);
        return json(response, connection);
      }
      if (path === '/api/bookings/manage' && bookingManagement) {
        maxAttempts(request);
        if (request.headers.origin !== origin) throw new BookingError(403,'Use the booking page.');
        const {schedule,connection}=profile(url);
        return json(response, await bookings.manage(await input(request),schedule,connection));
      }
      if (path === '/api/bookings') {
        maxAttempts(request);
        const {schedule,connection} = profile(url);
        if (!schedule.enabled || (!demo && (!google.connected() || !connection))) {
          throw new BookingError(503, 'Online booking is currently unavailable.');
        }
        return json(response, await bookings.book(await input(request), schedule, connection), 201);
      }
    }
    return json(response, { error:'Page not found.' }, 404);
  } catch (error) {
    if (!(error instanceof BookingError)) console.error('CRM request failed:', error.code || error.name);
    if (!response.headersSent) return json(response, {
      error:error instanceof BookingError ? error.message : 'Something went wrong. Please try again.',
    }, error instanceof BookingError ? error.status : 500);
  }
});

server.listen(port, bind, () => {
  console.log(`Fenn CRM admin ${origin}/admin/`);
  console.log(`Booking page ${origin}/book/${slug}`);
  if (!process.env.CRM_ADMIN_PASSWORD) console.log('Admin username: admin. Local password file:', resolve(defaultDataDir,'admin-password'));
});
