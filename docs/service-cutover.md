# Service handover, 26 December 2026

Hold the switch. This integration combines #18, #20 and #21 on 6576fb6. Review the combined diff once. Do not apply those branches again after accepting their equivalent here. CRM migration is outside this release.

## Before release

1. Confirm GitHub review, required checks and owner sign-off for the exact SHA. Keep existing production processes and jobs running. Record private configuration, DNS, ingress and active sender state. Protect state, signing keys, calendar tokens, site archive and runtime settings separately from Git.
2. Rehearse in a separate Docker environment with empty or synthetic data, no production credentials and external delivery blocked. Use demo mode for form and calendar fixtures only. Verify role boundaries, host routing and anonymous access through an equivalent proxy. Never expose admin, state or internal APIs.
3. Marketing mail including contact tests now requires CRM_UNSUBSCRIBE_VERIFIED=1 and the canonical HTTPS CRM_URL. Prove anonymous GET and confirmed POST on /unsubscribe with synthetic tokens, including replay and a changed address. Redact tokens from logs. Arrange verification and a compatible rollout before deploying so existing delivery is preserved. Keep historical unsubscribe handling available independently. A Fenn token cannot validate an old provider link.
4. Run the approved backup again immediately before a release. Verify the off-host digest, restore to a disposable networkless volume, run integrity and foreign key checks and record the matching image. Use the GitHub release process in release.md and containers.md. Confirm the deployed revision, health checks, inbox availability and existing delivery state after each change.

## Landing sites and intake

Compare /admin/landing-pages against /admin/landing-candidate and /admin/forms. The new text-only pages omit media, tracking, embeds and original scripts. The route count measures render coverage only. Verify wording, offer, links, redirects, search metadata, consent and each final destination against its original. Review the full funnel inventory for unpublished or unassigned pages as well.

| Host under fenn.digital | Mapped | Rendered | Required checks |
|---|---:|---:|---|
| seo | 27 | 27 | Practice permission wording and guide fulfilment |
| freewebsite | 7 | 7 | Hosting instructions, brief and upload decision |
| meet | 6 | 6 | Demo capacity, website call and feedback routing |
| leadgen | 5 | 5 | Enquiry handling and availability |
| bye | 2 | 2 | Redirect candidates only. Verify source tracking domains and historical suppressions |

The 13 root form entries comprise 11 forms and two folders with five more forms. Review all 16 field sets. Ten have no upload or business hold. Strategy and Freedom additionally require verified storage. Four remain held, including SEO intake which also requires storage. Check privacy wording, retention, staff ownership and follow-up for each. CRM_PUBLIC_FORMS takes comma-separated slugs. New submissions appear only in the private response inbox. No contact creation, marketing grants, automatic notification or enrolment. Test a synthetic submission twice and verify one response. Check permissions, limits and deletion policy before collecting real enquiries.

Prove every /forms and /book destination, required booking APIs and static asset anonymously through the public edge first. Review non-admin access rules separately. Record the tested paths in FENN_VERIFIED_TARGETS and one approved hostname at a time in FENN_NATIVE_HOSTS on the landing service. Both use comma-separated lists. The allowlist does not test network reachability. Exercise Host routing before DNS. Verify TLS, status, assets and synthetic end-to-end behaviour. Keep GHL reachable for rollback.

### Forms and uploads

The website opt-in now has three choices and continues to website-consultation. The lead magnet continues to local-seo. Both require a ready calendar. Check the redirect and actual availability anonymously before activation. Treat hosting setup as an acknowledgement only. The extension request needs an agreed business outcome. Both sector SEO enquiries retain separate optional service and marketing text choices for review only. The source disqualifies a No response about a three-month retainer without a visible associated question. Confirm the question, qualifying branch and policy URLs first.

The 16 direct links under crm.fenn.digital/widget/form/ redirect only for approved targets, dropping query strings. Check that prefill or attribution is not required. Replace embedded forms with verified links or review permitted frame origins separately. Do not redirect the entire hostname.

Use a dedicated private versioned bucket with public access blocked and encryption enforced. In a disposable staging environment, set CRM_FORM_S3_BUCKET, CRM_FORM_S3_REGION, CRM_FORM_S3_ACCESS_KEY, CRM_FORM_S3_SECRET_KEY and optional CRM_FORM_S3_TOKEN through the mounted runtime secret. Restrict the identity to PutObject and GetObject for intake/* only, without delete, list or backup access. Set CORS for POST from the exact CRM origin. Stage with CRM_FORM_S3_VERIFIED=1 and a single enabled form. Keep production disabled pending these checks.

1. Upload synthetic JPEG and PNG files and an optional PDF in the final website slot. Check rejection above 10 MiB per file and five files per response. Confirm no binary reaches the application host.
2. Confirm a five-minute signed POST, a fifteen-minute submission receipt and a private version reference in the owner inbox. Test interrupted uploads, expiry, wrong origin, wrong size and a second submission. Preserve referenced versions on rollback.
3. File metadata alone cannot establish safe contents. Quarantine, scan and validate file contents before staff retrieval. Verify version-specific retrieval, retention, orphan cleanup, edge rate limits and cost alerts before allowing real files. Do not copy historical media.

### Unsubscribe handover

On 26 December the live GHL workflow showed seven past enrolments and none queued. The trigger is the Unsubscribe tracking link. Its action enables outbound DND for email. Both public paths displayed a confirmation without identifying anyone. The new production route returned page not found before deployment. Keep the tracking service active until the actual links in previously delivered messages have been inventoried and traced. Do not click a real subscriber token as a test.

1. Check the live provider suppression list, complaints, hard bounces and email DND before retiring any source. Preserve stronger restrictions. Check every tracked hostname, including intermediate redirectors. A link on a provider-owned hostname may require that service to remain available.
2. Verify GET and POST anonymously through the edge on an isolated instance with a synthetic database. GET must not write. Check both one-click encodings, stale addresses, duplicate contacts, repeat clicks, unrecognised tokens, DND and post-restart delivery refusal. Exclude token query strings, addresses and POST bodies from logs.
3. A native marketing link uses an opaque token. An old landing URL has no trustworthy address. The two enabled landing routes redirect to the canonical /unsubscribe without forwarding query details. Include /unsubscribe in FENN_VERIFIED_TARGETS only after the complete flow passes. Anonymous address entry records marketing suppression with a uniform response. It never grants permission or removes existing DND. It does not grant an anonymous visitor power to disable transactional mail. Retain GHL for the original email-wide restriction until equivalent verified processing is available.
4. Prove consent restrictions survive rollback and verify provider-side feedback independently. Never turn off the only working endpoint for previously issued links.

### Historical tracking host

A mailbox sample contained 53 distinct unsubscribe URLs and 45 ordinary links on the same crm.fenn.digital click path. These are tracked URLs, not people or proof of withdrawal. Preserve that host and the subscription while inventorying all previously sent mail. No wildcard redirect. Verify DNS, whitelabel access, other APIs and redirect dependencies separately.

For isolated replay, supply a private JSON array of url and destination pairs on standard input to `node legacy-clicks.mjs /private/routes.json`. Use reviewed historical links from sent content only. Inspect the link label and destination offline without following it. Store the output privately as reviewed-clicks.json beside routes.json. Never include the raw export in the image, logs or repository. Only an exact digest match can redirect, and only to a listed Fenn page or the email preferences form. A partial digest list is a rehearsal fixture only.

FENN_REVIEWED_CLICKS=1 is off by default. Test the exact click path on the landing service in isolation. Unmapped clicks must never change preferences, forward tokens or report success. Any unknown destination, missing coverage or email-wide DND gap blocks switching. Never direct all requests for the tracking hostname to this service.

## Appointments

Seven appointment types are in booking-profiles.mjs. Store CRM_BOOKING_PROFILES as a private JSON object keyed by service slug. Each needs approved=true, matching type, target, conflicts including the target and a reviewed schedule with enabled=true. Verify availability, holidays, timezone, buffers, notice, assignment, form and reminder rules per calendar. Four personal calendars need owner mapping. Two rotation calendars and the demo event require actual team or capacity handling unless the owner confirms single-organiser behaviour with confirmedSingleOrganiser=true. Preserve the existing default booking link.

The Local SEO calendar exposes the 5-mile-takeover alias and one assigned organiser. Its Work Hours schedule uses Europe/London, Wednesday and Thursday 06:00–23:00 and Sunday 14:00–18:00. Verify buffers, booking rules and date exceptions before enabling. Profile weekly maps each enabled weekday (Sunday 0) to an array of start and end pairs in HH:MM. The exceptions object maps ISO dates to replacement arrays. An empty array closes a day. Test the public alias and the canonical route.

Set useSourceRules on each reviewed profile only after confirming the source schedule, date exceptions, organiser and absence of any hidden constraints. replaceDefault on website-consultation applies that profile to the original default route. Keep both flags off until approved. The two rotating calendars showed one organiser. All six staff calendar summaries showed Wednesday, Thursday and Sunday with varying hours. The exact Work Hours range was opened on Local SEO. Check individual exceptions before enabling the shared schedule. Demo Call showed one seat, Monday to Thursday 10:00–16:00. No production booking was made.

| Calendar | Interval (min) | Notice | Window (days) | Buffers (min) | Daily maximum |
|---|---:|---|---:|---|---:|
| Clinician Website Fit Call | 30 | Blank | Blank | 15 / 15 | Blank |
| Website Consultation | 30 | 1 hour | 60 | 15 / 15 | 5 |
| Mortgage Broker | 30 | Blank | Blank | 15 / 15 | Blank |
| Local SEO Review | 30 | 3 days | 6 | 0 / 0 | Blank |
| Never Miss Any Call Again | 30 | 1 hour | 60 | 15 / 15 | 5 |
| Demo Call | 30 | 1 day | 30 | 0 / 10 | Blank |
| Local SEO | 60 | 1 day | Blank | 0 / 0 | Blank |

On 26 December the owner chose 30 days for all three blank date windows. The other four windows remain as recorded. The daily cap includes pending local reservations and in-flight moves. Check historical bookings outside Fenn separately. Blank notice is provisionally zero, and blank buffers are zero. Validate time boundaries and date range semantics against GHL.

CRM_BOOKING_MANAGEMENT controls signed change links. Protect the management key across restores. Test collisions, Meet creation, reschedule, cancellation and stale reminder removal using a sandbox calendar. Public availability was visible for the existing booking page. No live booking was made. Reconcile three pending email reminders for 6 January before enabling any booking sender. Review SMS separately.

## Delivery ownership

- Follow webcare-cutover.md. CRM_WEBCARE_READER=billing-notices selects the account-checked live reader independently of Stripe writes. Keep the source timer until a controlled handover. Check two service approvals and seed times privately. Test 30-day recurrence. Stop the equivalent source only at the authorised boundary and confirm exactly one future job per eligible subscriber.
- Stripe returned three active subscriptions. Three further historically active subscriptions were cancelled. Two active renewal dates differed from the stored snapshot. Use fresh Stripe reads. The stored events reviewed were test events. Verify a live provider receipt read-only, signature handling and retry deduplication before relying on the webhook. Keep Stripe failure and expiry messages with Stripe. Resolve duplicate renewal ownership before the first seven-day window on 29 December. Never replay old receipts.
- Keep CRM_ENABLE_BILLING_CALENDAR and STRIPE_ENABLE_SUBSCRIPTION_WRITES off in production. Review scheduled invoices and future subscription starts with test fixtures, including cancellation and retry. No live charges are required for these checks.
- Follow workflow-disposition.md. Check the content dependencies below before retirement. Keep historical content privately. Do not send test campaigns.

## Email inventory

Both root pages and all seven folders were checked on 26 December. The 26 campaign entries include three folders. The 25 template entries include four folders. Each table excludes folder rows.

| Campaign location | Sent | Draft | Failed | Total |
|---|---:|---:|---:|---:|
| Root | 17 | 4 | 2 | 23 |
| Local SEO Onboarding | 1 | 1 | 1 | 3 |
| Marketing emails | 4 | 1 | 0 | 5 |
| Website consultation | 0 | 6 | 0 | 6 |
| All | 22 | 12 | 3 | 37 |

No pending campaign appeared in these listings. All three failures involved resends to unopened recipients. Preserve reports and failure reasons without retries. Archive sent versions and keep drafts private until reviewed. Check sequences and workflow-based mail separately.

| Template location | Design | Code | Plain text | Total |
|---|---:|---:|---:|---:|
| Root | 13 | 7 | 1 | 21 |
| Free website | 3 | 0 | 0 | 3 |
| Local SEO Journey | 0 | 0 | 10 | 10 |
| Affiliates | 1 | 0 | 0 | 1 |
| Website onboarding | 1 | 0 | 0 | 1 |
| All | 18 | 7 | 11 | 36 |

This is listing coverage only. A provider editor returned 404 during navigation. Validate access to each retained body separately. Cross-reference IDs from workflows and queued jobs, inspect merge fields and links, replace provider-only assets, check unsubscribe behaviour and render offline. Review billing defaults against Stripe before selecting any template. No content import or delivery was performed.

## Recovery and abort criteria

The approved backup completed at 01:19:27 UTC on 26 December. Local and independently retrieved S3 copies matched SHA-256. SQLite integrity returned ok and zero foreign key errors. The isolated restore contained 74 ordinary tables and a trial schema change rolled back. This verifies the database only. Prove a clean-host rebuild including state, secrets and landing archive and check the next scheduled backup separately.

Stop on a missing response, incorrect booking, duplicate job, delivery change, broken opt-out or failed health check. Revert the affected host to the recorded origin and restore the previous approved GitHub image and flags. Reconcile new submissions, suppressions, bookings and provider receipts before restarting a sender. Never blindly replay or overwrite newer state. For database damage, preserve the current volume and obtain recovery approval before restoring a verified snapshot to a new volume. Test it isolated first. Require separate approval to retire GHL.

## Email restriction evidence and feedback

The private 25 December restriction snapshot passed its checksums. All 91 profiles had recorded flags including the previously incomplete 18. Three had global and email DND. All three showed those flags in the live source and an imported suppression warning in Fenn on 26 December. The deployed warning does not distinguish channels. The candidate now names the inherited channels separately from editable staff preferences. The snapshot alone cannot establish a current full suppression list.

The two published GHL workflows reported seven unsubscribe enrolments and eight spam or bounce enrolments. Both displayed no records in the 60-day history view. Do not sum these counts as unique people. Require the historical provider suppression ledger and subsequent changes before sign-off. No opt-ins can be inferred from missing events.

The candidate accepts authenticated POST requests on /smtp/brevo with a dedicated Bearer value from CRM_BREVO_FEEDBACK_KEY. Keep this separate from provider API keys. Use a Fenn-only transactional event feed and never send a secret in the URL. The route is inactive without configuration. Test a restricted staging endpoint first. Reject missing authentication, invalid batches and unsupported event types. Confirm suppression on hard_bounce and spam, marketing withdrawal on unsubscribed, and no permanent suppression on soft_bounce. Verify repeated delivery and no lost events during cutover. Do not enable until edge authentication, log redaction and the live provider integration have been reviewed. No Brevo settings were changed.

The Brevo transactional blocked and unsubscribed view displayed no entries and no outbound webhook was listed during review. This does not cover historical GHL events. Obtain a private location export covering email restrictions, complaints, bounces and old link destinations. Compare in isolation and post aggregate discrepancies only.

## Revised intake scope

Campaigns and inactive source workflows are excluded. Leave GHL originals intact. Existing Fenn workflows remain untouched. The Automation review tab lists 56 entries marked Published at capture, irrespective of current enrolment count. It compares names with non-archived graphs and automation definitions. A name match or a related service is not proof of equivalence. Validate triggers, branches, re-entry, timing, instructions, payment side effects and source cut-off before activating anything. importDrafts accepts only reviewed native definitions and stages graph drafts. Reconcile any matching name before treating it as a duplicate.

Marketing → Templates → GHL template review accepts a private fenn.template-review.v1 JSON bundle. It must contain a templates array of kind template, folder, name and body. The review inbox compares folder and name and refuses a conflicting change atomically. Importing never creates a campaign or makes the text sendable. Verify each source subject, rendered copy, service classification, variable and destination. Check footer and unsubscribe processing separately. Private files stay out of the image and repository.

On a detached copy, run restrictionBatch with verified sourceId, current email, the original restricted tags, emailDnd and globalDnd. Do not fill missing external IDs from email alone. The five-record rehearsal used export-matched fixtures with simulated external ID links. Two source tags were distinct from the three DND profiles. Treat all five as marketing exclusions. A tag alone does not prove a specific withdrawal event. The importer preserves existing restrictions, adds only supported source tags, refuses ambiguous matches, and suppresses historical tag events inside its transaction. Check native_outbox and the audit, run twice and verify later edits still generate events. Obtain current historical evidence and approval before a production import.

The 26 December live tag filters returned exactly one contact for email stop and one for dnd. Both matched the corresponding source addresses privately. Avoid rewriting these tags. The marketing gate now checks restrictive tags across duplicate addresses before any marketing delivery. It does not convert a tag into permission or a service-wide withdrawal. The isolated template review recorded 36 distinct folder and title pairs on both the initial and repeat imports. The source previews provide visible copy and link references only. Verify subjects, dynamic data, formatting and provider-specific links before making them sendable.
