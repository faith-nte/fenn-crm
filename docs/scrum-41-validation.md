# SCRUM-41 — Marketing and native billing automation
Sprint 12 / Epic SCRUM-40

## Source and release safety
The deployed source baseline is committed separately in the private Fenn CRM repository on branch `baseline/scrum-41-live-source`. Work is based on that snapshot, not on the older public-origin checkout. The legacy repository was made private. Use a feature branch and review overlapping Sprint 1–3 work before merging. No Docker change, live data, .env, credentials or database are included.

## Delivered in this branch
- Payments contains financial records and an optional transactional email template choice on draft creation. Draft creation does not contact Stripe or send email.
- Marketing has versioned transactional/marketing templates, edit/duplicate/history, sample-variable preview, owner-only test-send with explicit confirmation and environment gate, campaign drafts/permission checks and delivery history. Existing marketing campaign sending remains disabled.
- Automation configures one native email action per billing trigger, enable/disable, record type and minimum amount conditions, and execution history. Existing durable outbox, Gmail reservation/idempotency and verified read-only Stripe transport are reused. No n8n runtime dependency added.
- Existing request, checkout invitation, payment receipt and renewal reminders are preserved, with additional manual due/overdue notices, renewal receipt, payment-failure and cancellation triggers. New due/failure/cancellation workflows default disabled. Manual invoice watches start only when an eligible finalisation event or action is observed, not by bulk importing invoice history. Pending reminders are cancelled or marked uncertain on paid/void/cancellation. Invoice state and customer address are rechecked. Customer and sender are checked again by the mail transport.
- Outbox jobs snapshot template version and conditions, share a receipt/renewal dedupe key and retain transition audit metadata. Retry uses the existing Gmail request ID. Ambiguous send results are not treated as a confirmed delivery.

## Safety gates / not yet validated against live systems
- Keep `CRM_BILLING_EMAIL=0`, `CRM_MARKETING_TEST_EMAIL=0`. Do not rotate real Stripe webhook keys in this branch or deliver live email until the owner verifies mailbox, Stripe account, signing secret, portal login and start timestamp; ensure duplicate Stripe-generated emails are disabled or intentionally routed.
- The failure path requires an injected, customer-bound Stripe portal session provider; production does not initialise one. Without separately approved least-privilege session creation it safely skips. Stripe's portal session URL includes a short-lived secret; do not log it, and review secure customer authentication/link delivery before enabling this provider. Other notices use the existing verified Stripe portal login and hosted invoice/checkout link.
- Synthetic webhook rotation was tested with old and new fake secrets; actual rotated live webhook remains unverified.
- Controlled owner delivery was simulated with a fake mail transport; real test email not sent. Enable only after confirming exactly one owner CRM contact equals the approved connected mailbox.
- The existing campaign consent exclusion and draft workflow are reused; campaign scheduling/delivery approval work remains with SCRUM-29/30. Other non-billing event contract and workflows remain with SCRUM-25/27.
- HTTP and isolated automated tests pass. Visual browser smoke was attempted but local Chromium executable is unavailable; static HTML nesting/unique ID checks passed. Production GUI acceptance remains pending.

## Rollback / deployment
Do not overwrite the running checkout during development. Before integration, compare the other feature branch and take a new protected backup. Restore exact pre-change code via baseline branch and SQLite backup/config archive if necessary. Stop delivery worker and keep flags disabled; take an additional backup before restoring the database to avoid discarding later records; preserve permissions, verify SHA256 checksums and SQLite integrity, restart and verify CRM health. Migrations are additive; no table drops, no historical task backfill. Existing safe baseline has 50 passing tests. Test this branch with a fresh synthetic DB and `npm test`; no live keys or contacts. Full restore rehearsal and production acceptance are outstanding.
