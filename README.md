# Fenn CRM

Internal Fenn Digital CRM and appointment booking MVP. One owner, one business mailbox, one calendar. No n8n. Development starts from a new private repository. The code is a pre-production foundation, not a validated replacement for GoHighLevel.

## Architecture

- Next.js App Router UI and API, PostgreSQL relational storage.
- AWS Lightsail minimum Linux plan for development/pilot; PostgreSQL, Next.js and worker capacity must be tested before public launch. Build off-server; move the compiled standalone output and required static files.
- Calendar and Gmail OAuth via server-side refresh-token access. SNS SMS via AWS SDK. A PostgreSQL queue and lightweight scheduled worker instead of n8n.
- Default booking rule for review: Monday–Friday 09:00–17:00 UK time, fixed 30-minute sessions, next seven days displayed.
- Owner-only dashboard uses configured Basic credentials over HTTPS with reverse-proxy rate limiting. Do not expose port 3000 or PostgreSQL publicly. This initial owner-auth mechanism is a provisional MVP design.

## Local setup

Install Node.js 24 and PostgreSQL; create a dedicated database and role. Run `npm ci`. Copy `.env.example` to `.env`, use real secrets only locally, never commit it. Set environment values via a secure process or run `node --env-file=.env scripts/migrate.mjs` and `npm run dev`. Next.js reads .env. Use `npm test` for synthetic provider and PGlite schema tests, `npm run build` to compile, and `node --env-file=.env scripts/worker.mjs` to process queued notifications.

## Integration setup (not completed)

1. Select one Google Cloud project, enable Calendar and Gmail APIs and configure OAuth consent and a compatible server OAuth client. Authorise only the permissions needed for calendar read/write and Gmail send, with offline access for the owner, and store the refresh token using restricted permissions. Verify that the chosen Workspace account can generate Meet conferences. Do not commit credentials.
2. Configure the sender and calendar IDs, HTTPS base URL and freshly generated booking signing secret (at least 32 random bytes). Keep the secret stable and rotate only with a plan for existing links.
3. Configure AWS credentials using a least-privilege mechanism, region and SNS transactional SMS sender requirements, spend limits and test recipients. Never put credentials in source code. Confirm local delivery rules and actual pricing.
4. Test using synthetic records and controlled addresses/numbers before public traffic. A real booking must generate a Calendar event and Meet link before confirmation. If the calendar operation is ambiguous, reservation stays pending; owner must reconcile using the deterministic Google event ID (appointment UUID without hyphens), rather than send a duplicate or release the slot. Failed or ambiguous notification jobs are flagged for manual review; never blindly retry a send.

## Lightsail deployment checklist (not executed)

- Install supported Node.js and PostgreSQL, create a dedicated unprivileged OS user and database role; bind database and application to localhost. Use a firewall with SSH limited to your management IP and public HTTPS only (HTTP only as required for certificate provisioning/redirect). Set up DNS and trusted TLS. Use example Nginx configuration as a starting point, validate and tailor it. Add monitoring and restricted log access.
- Build on a machine with adequate RAM and a compatible Linux runtime. Copy `.next/standalone`, `.next/static` into `.next/standalone/.next/static`, and public files if present. Deploy worker files and production packages separately or in the same release directory. Verify all paths; run migrations before starting. Set up and review example systemd app and timer units. Use a restricted `/etc/fenn-crm/env` file; never commit it. The timer runs every minute, replacing cron. Set up memory, disk, CPU, queue delay and response latency monitoring; upgrade RAM if testing fails.
- Set an encrypted off-server backup schedule (for example pg_dump with backup-specific least privilege) and decide retention. Test restoring to a separate database. Maintain deployment rollback instructions; do not downgrade a schema without an explicit migration. Restore procedures and retention remain unverified.
- Before cutover: verify all required GHL funnels and exports, provider permissions, actual email/SMS delivery, concurrency in real PostgreSQL, owner access and proxy rate limits, load/backup/restore and calendar changes. One booking page is only an MVP; no cancellation of GHL until required flows and safe rollback are confirmed.

## Current limitations

- Google credentials, DNS, AWS instance, SNS sender and real integration tests are not provisioned. Pending calendar reconciliation requires owner action; external calendar edits can race with booking and need operational review. A Meet conference may be generated asynchronously by Google; the pending state must be reconciled rather than confirming early.
- Cancellation is implemented; rescheduling currently means cancel then book again, not an atomic transfer. Improve before launch if that acceptance criterion is required. Calendar changes made outside the app are not yet reconciled automatically.
- Read-only dashboard, contact records and booking activity are implemented. Manual CRM email composition and selective reply ingestion are P1 and not implemented; tables are reserved for them. Delivery job statuses reflect submission/review rather than proof the recipient received a message.
- Tests use PGlite and synthetic providers, not live PostgreSQL concurrency, production traffic, real messages or Google. No production deployments or migration have occurred.
