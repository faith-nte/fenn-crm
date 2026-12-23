# SCRUM-25 native automation — backend integration

## Review and integration boundary

Based on private SCRUM-27 native-outbox commit `1703763a48dee6677c739b8e63ef1071fe96f6ab` (tree `c1f4f5322f44e07e70986dd4178310a2f6f0b2f1`), stacked on SCRUM-41 workspace `c5946a8` and reporting integration `86897ce`. Existing CRM automation is
not replaced:

- SCRUM-27: reuse its `native_outbox`, signed scoped event contract, event history, receipts, and transactional lease/retry worker. Register synchronous CRM event handlers with that single worker. Preserve original historical and newly emitted Growth held rows, with SCRUM-27's capture trigger. No duplicate producer triggers, event claims or event retries; optional external webhook remains disabled unless separately configured.
- SCRUM-39/41: existing Stripe verified notices and billing outbox remain the
  sole standard billing notification path, including invoice finalisation,
  successful/failed payment, subscription setup/renewal/cancellation and
  due/overdue reminders. No new billing provider calls or duplicate billing jobs.
- Existing booking notification worker remains the sole standard confirmation
  and 24h/1h/15m email/SNS reminder path. The generic dispatcher supports
  additional explicitly configured internal review/email actions, with
  before-appointment timing and owner approval. Generic SMS is not added:
  SNS has no reliable provider idempotency for ambiguous requests.
- Reuses Marketing templates and pinned versions, existing native audit table,
  existing CRM Gmail reservation/reconciliation, contact and permission data.
  Generic definitions share the SCRUM-41 automation_definitions table (with stage/timing/activation metadata); its existing UI and APIs now route native events to the dispatcher. Billing definitions remain compatible with their existing API. No n8n dependency.

## Trigger capture and limitations

- contact.created: new native contact insert (source_id null); archived import
  deliberately excluded; capture occurs in the contact transaction.
- opportunity.created: new enquiry represented as a new opportunity; no
  separate inbound enquiry receiver exists in this baseline.
- opportunity.stage_changed: existing opportunity stage/version contract.
- appointment.booked, appointment.rescheduled, appointment.cancelled:
  maps SCRUM-27 appointment.confirmed/released/rescheduled event names to the owner's booking/cancellation/reschedule names. The handler resolves current state; failed reservations without linked contacts are not customer cancellations.
  Current CRM public booking endpoint creates appointments; an external Google
  calendar reschedule/cancellation ingestion route is not implemented here.
  Generic actions recheck current DB state and verify Google Calendar before
  sending a booking-related message; cancellation messages require confirmed
  CRM cancellation state. Do not claim external calendar changes are captured.
- Existing Stripe scheduling and security remain unchanged. Invoice-created
  notifications are issued only after verified finalisation, not local drafts.

## Authenticated API contract for SCRUM-41 interface integration

All paths below prefixed `/admin/api/automation/`. GET requires owner auth;
POST additionally requires same-origin request and JSON. These endpoints are
additive; existing billing `workflows` and `history` are unchanged.
The combined compact SCRUM-41 editor now offers generic contact/opportunity/booking triggers, stage conditions, review/email actions, before-appointment timing, and native job status/failed count plus individual review and approval. The common definitions/action endpoints route generic records to the same functions as the additive endpoints below.

| Method / path | request / response |
|---|---|
| GET crm-workflows | JSON export: definitions, trigger IDs and delivery gate |
| POST crm-workflows | name, description, trigger, action ('review' or 'send_email'), templateId for email, stage optional for opportunity events, timing ('immediate','delay','before_appointment'), offsetMs (0 immediate, 1 minute–90 days otherwise); edit includes id & expectedVersion. Save always returns draft. |
| POST crm-status | id, expectedVersion, status ('active','paused','archived') |
| POST crm-duplicate | id; copy is always draft |
| POST crm-test | id, optional syntheticStage; returns synthetic result and preview, no delivery or queued job |
| GET crm-jobs | redacted execution history incl. held, pending, sent, review, cancelled, failed |
| GET crm-job-review?id=... | owner-only pinned subject/body and verified current recipient (null if ineligible); for human approval |
| POST crm-approve | id, confirmation='APPROVE EMAIL'; explicit per-job approval, no production approval when delivery disabled |
| GET crm-alerts | persisted failed jobs/invalid events and count; UI must surface this list to owner |

New definitions stay draft; edit/duplicate requires fresh explicit activation.
Activation uses outbox sequence cutoff to prevent historical replay; pause,
archive and editing cancel queued actions. Condition mismatch, recipient
change, DND, consent withdrawal, stage/version change and obsolete appointment
cancel before sending. Marketing requires explicit consent; transactional
does not require marketing consent but still respects DND and address ambiguity.
Billing variables are rejected in generic email templates.

## Safe processing

SCRUM-27's worker atomically writes the receipt and per-definition downstream job in its savepoint. Job is unique per workflow/event and business transition, so separately signed event IDs for the same business change do not duplicate actions. Version is pinned. Internal review actions
transition to review when due. Email jobs are held until individual owner
approval. Worker is serialized per process, condition and recipient rechecked,
then claim with a five-minute lease; existing `conversationMail.send`
reserves the job UUID and reconciles without uncontrolled resend.
Retry same UUID with bounded exponential 1/2/4 minute backoff; fourth
unconfirmed attempt becomes failed and visible in the owner alerts API.
An interrupted send resumes with the same UUID or dies after the limit.
No raw provider exceptions enter audit logs. Failed jobs need operator review;
do not create a new send attempt to bypass provider ambiguity.
All generic email disabled by default (`CRM_AUTOMATION_EMAIL=0`). Future
activation requires owner-authorised exact `CRM_AUTOMATION_MAILBOX`, provider
configuration, per-job approval, and deployment review. Demo mode never sends.

## Validation and outstanding acceptance

73/73 reporting baseline tests and 80/80 SCRUM-41 workspace suite passed via combined regression; combined suite
104/104 (13 SCRUM-25 tests plus 11 SCRUM-27 tests and 80 workspace tests), with stripped environment and all delivery gates off.
Synthetic-only local SQLite fixtures tested contact capture/import exclusion,
transaction rollback, opportunity and stage conditions, booking lifecycle,
delayed/before-appointment schedules, restart recovery, no duplicate execution,
backoff/dead-letter alerts, draft/activation/pause/archive/duplicate, consent
revocation, recipient change, pinned versions, sender mismatch, protected API,
CSRF, and synthetic preview. No AWS, Gmail, Stripe, SMS or real customer data used.

The parallel SCRUM-27 contract is integrated in this candidate; remaining: external booking reschedule/cancellation ingestion and actual inbound
enquiry source need reviewed integration; controlled live provider acceptance,
visual confirmation of owner-facing alert display and target Node 22 regression/staging verification
before production deployment; existing billing provider/portal acceptance remains
SCRUM-39/41. Do not mark SCRUM-25 Done or activate production. No Docker.

Rollback: branch is source-only; production unchanged. Before any combined
release, backup DB/config and old source, verify checksum, run isolated target
runtime tests with delivery off, use reversible service release switch. New tables/triggers/columns are additive against the verified production baseline. The generic action is stored in a new crm_action field, while the legacy billing action column is unchanged, including its existing CHECK. Deploy this combined commit; follow SCRUM-27's rollback instructions for its capture triggers and awaiting_event billing jobs. Reverting source does not require deleting data.
Treat queued approvals as untrusted if reverting/reenabling; audit before
activating. Never restore stale customer DB merely to revert source.
