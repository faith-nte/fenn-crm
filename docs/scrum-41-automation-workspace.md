# SCRUM-41 — compact Automation workspace

## Scope and review

Based on private `faith-nte/fenn-crm` integration commit
`86897ce23ed468ca4b5cbfb57e780ce977727969` (reporting + original deployed SCRUM-41
feature). The deployed source baseline was reviewed and committed by the original
SCRUM-41 release; this change was made in a separate source-only local checkout.
No production checkout, database, environment, systemd service, or delivery settings
were changed. Stack this PR on integration/scrum-28-33-41; retain the previous PRs
and resolve any subsequently changed shared admin.js, admin.html, styles.css and
server.mjs with their owners before release.

## Behaviour

- Compact searchable table and blueprint dropdown; name, trigger, template/action and
  status. Create opens the editor; select opens an existing automation. Archived
  rows are hidden by default but searchable with the archived/all status filter.
- Name, description, ten existing verified billing events, linked record kind,
  minimum GBP amount, transactional Marketing template, immediate or delayed
  execution (1 minute to 7 days), lifecycle actions and safe synthetic test preview.
- All create/duplicate operations start in draft. Activate explicitly, pause before
  editing active configuration, archive without deletion. Stale revision checks
  protect against concurrent editor changes. Original blueprint trigger is fixed;
  duplicate to choose a different trigger.
- One active definition per event trigger intentionally preserves the existing
  deduplication contract. To replace an active blueprint, pause it before activating
  another. No trigger/action fan-out.
- SMS may be recorded as a draft and simulated, but activation is rejected:
  the billing engine has no verified phone/consent/sender path. No SMS provider
  is invoked. Marketing campaign templates are not eligible for billing emails;
  the existing billing record-specific template override still takes priority.
- Additive SQLite migration seeds all ten original workflows while retaining their
  state, conditions, selected templates and timestamps; subsequent migrations
  do not overwrite edits. Legacy API/table remains for compatibility. New
  definitions drive the native billing executor. Each new queued job pins the
  definition activation, condition, template version and due time. Pause/archive
  invalidates previously queued jobs; they cannot resume after reactivation.
  Existing job IDs, retries, audit records and provider checks remain. Reservation
  already in flight cannot be recalled; uncertain reservations remain uncertain.
- Event time/scan window must not predate new activation. Delayed jobs are evaluated
  against current verified provider state; expired reminder windows, invoices paid
  or cancelled meanwhile, and mismatched recipients are skipped, not force-sent.
  Test preview uses a fictional £150 billing record, with an inferred sample record
  type and placeholder links, not a live record or real provider send.
- Existing global delivery gate and owner auth/CSRF checks unchanged. No n8n.

## Verification (23 December 2026)

Node v24.24.0 isolated clean environment; CRM_DEMO=1, CRM_BILLING_EMAIL=0,
CRM_MARKETING_TEST_EMAIL=0, CRM_NOTIFICATION_EMAIL=0, CRM_NOTIFICATION_SMS=0;
fresh temporary fixture storage, no production data or credentials. npm test:
80 passed, 0 failed. Includes all 73 prior tests, migration/lifecycle/validation
tests, delayed queue and no historical event regressions, real owner-only HTTP
handlers, and DOM interaction test of actual Automation implementation. No real
messages or charges. Browser rendering has not been verified: this executor's
Chromium launcher lacks its browser binary. The DOM test is not a visual test.
The original provider/portal permissions, actual Stripe webhook and owner test
delivery acceptance remain outstanding.

## Integration and rollback

1. Coordinate review of stacked PR and shared files. Test exact combined commit in
   an isolated Lightsail checkout using Node 22+ and fresh synthetic SQLite data.
2. Run npm test with delivery flags disabled as above. Confirm desktop/mobile
   layout at 1440px and 390px, keyboard focus, search/dropdown, filters, form
   validation, duplicate, test, activation conflict, pause and archived filter.
   Check the list scrolls within its wrapper on mobile. Verify Marketing, Payments,
   Pipeline and navigation still work. Do not activate real delivery.
3. Owner-approved release only. Back up application, consistent production SQLite
   snapshot, and configuration on server, check hashes and SQLite integrity;
   retain current deployment for rollback. Apply new application migration only
   during coordinated release, preserve original rows and existing queue states.
   Compare counts and legacy field mappings before and after; confirm delivery
   flags remain off and verify owner-only endpoints, health and live UI.
4. Rollback requires coordinated worker stop and approved restore/reconciliation.
   Never blindly restore a stale database over newer customer records: additive
   schema can remain, but original engine cannot interpret custom automation
   definitions or new activation IDs and delays. Keep delivery disabled,
   preserve/reconcile queue and definitions from a fresh backup before reverting.
   No independent deployment, restart or merge performed.

Keep SCRUM-41 In Progress until integration and browser verification are complete.
