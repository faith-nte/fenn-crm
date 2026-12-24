# Fenn Digital CRM

The first release covers contact import and the website consultation booking page. It uses Node.js 22.16 or newer and a local SQLite database. The imported contacts and credentials are stored in the private `.data` directory.

## Local access

Run `npm start` from this folder. Open `http://localhost:4310/admin/` for Contacts and Calendar, or `http://localhost:4310/book/freedom-15-website` for the public booking route. The admin username is `admin`. By default the server generates a password in `.data/admin-password`. Use a private `.env` to set a different password.

Use **Import Fenn archive** to load the archived contact records and associated notes and tasks. Keep your private archive outside this repository. Set `CRM_HIGHLEVEL_ARCHIVE` if the archive is not the sibling directory named `Goal 11, archive`. **Import JSON** accepts another HighLevel contact export. Re-importing matches contacts by HighLevel ID. Both actions are available from Contacts.

## Import HighLevel conversations

Import contacts first, then run `npm run import:conversations` against the same archive. The importer combines the paged message exports and individual conversation histories, deduplicates by HighLevel message ID, and links records by HighLevel contact ID. It reports messages whose contacts are missing from the CRM. You can also pass an exported JSON message array with `npm run import:conversations -- /path/to/messages.json`.

Open **Conversations** in the admin navigation, or open a contact and select **View conversations**. The inbox displays imported history and attachment links for reference.

## Send and reply from Conversations

Enable the Gmail API in the Google Cloud project for the CRM's existing OAuth web client. In **Conversations**, choose **Connect Gmail** and approve read and send access for the mailbox you want to use. This uses the same registered callback URL as Calendar and stores a separate authorization.

Use **New email** to select a CRM contact, or **Reply** on an email in a conversation. If an imported message can be matched to the connected mailbox, the CRM replies in that Gmail thread. The compose window shows when a message will open a new email. **Refresh email replies** loads messages from Gmail threads linked to the selected CRM conversation.

## Import current subscriptions

Run `npm run import:subscriptions` after importing the contacts. **Payments** lists current live subscriptions from the latest archived GoHighLevel export, with existing Stripe references and period end dates where the archive confirms a match. This import records a snapshot in the CRM. Billing continues with the existing payment provider.

## Connect Google Calendar

1. Configure a Google web OAuth client with Calendar API access and register the exact callback URL, `http://localhost:4310/admin/google/callback` for local use.
2. Add `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` to a private `.env` and restart the app.
3. Open **Calendar**, connect Google, and choose the calendar that receives bookings and any additional calendars that block availability. Include any Google calendar holding appointments from HighLevel.
4. Review your working hours and enable online booking. The archive supplied the event length, time zone, buffers, notice and horizon. The initial weekday hours in this app are proposed defaults.

The app checks availability before showing slots and again before creating an event. Google Calendar sends the guest invitation when a live booking succeeds. Keep the existing appointment link in service until a real booking has been verified on the connected account. For public use, host it behind HTTPS with persistent storage, set `CRM_URL` to the final origin and register that origin’s callback URL in Google Cloud. The booking route retains `freedom-15-website`.

## Test mode

Start a separate loopback-only instance with a temporary database to try booking without Google.

```sh
CRM_DEMO=1 CRM_DATA_DIR="$(mktemp -d)" CRM_PORT=4311 npm start
```

The test booking route is `http://localhost:4311/book/freedom-15-website`. Run `npm test` for the local import, availability, concurrency and retry tests.

## Release operations

Follow the [release and recovery runbook](docs/release.md) and [reconciliation report](docs/reconciliation.md) before any rollout.
