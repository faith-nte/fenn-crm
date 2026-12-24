# Fenn CRM reconciliation before integration

Private origin https://github.com/faith-nte/fenn-crm, main 74736b7 (initial README only). The 17 remote branches resolve as follows, in dependency order.

| Revision | Source and decision |
| --- | --- |
| 31aebb4 | SCRUM-41 live-source baseline, Node and SQLite |
| 7c6e065 → 86897ce → c5946a8 | #2 Marketing and billing → #3 reporting and shared UI resolution → #4 automation workspace |
| 1703763 → 6fd4e64 | SCRUM-27 outbox → #6 integrates SCRUM-25 actions. Closed #5 (904af20) would introduce a competing dispatcher. Preserve separately. |
| 3c86306 + 4d05a8e → 72ec582 | #7 workflow builder and DND plus SCRUM-40 Marketing, shared suppression |
| e0601c8 → 03a7dd9 + handover → c59c29f | #8 cutover, #9 Contacts and inbox, #10 integrated billing handover. Do not replay earlier billing changes. |
| 774716e + c59c29f → 018e603 | SCRUM-44 SMTP and latest handover integrated on integration/scrum-44-39-test. Use this existing merge tree to retain conflict resolutions. |
| 16e7780 | Open #1 Next.js/PostgreSQL MVP overlaps booking, calendar, queues and deployment. Keep branch intact for separate parity review. No architecture switch. |

Git ancestry confirms all branch tips except #1 and #5 are in 018e603. Preserve original PRs pending approval. PR #10 reports deployed Contacts 03a7dd9 and Node 22.23.5. Neither establishes the current server state.

## Release hold

No authenticated Lightsail access available during this audit. Live remote, HEAD, branch, history, working tree including ignored source, service runtime, backup and restore status remain unknown. No claim of zero drift. Before approval, follow the release runbook, reconcile source-only differences on this PR and repeat regression. No production writes, backups or deployment performed.
