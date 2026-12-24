# Fenn CRM reconciliation before integration

Private origin https://github.com/faith-nte/fenn-crm, main 74736b7 (initial README only). The 17 branches preceding this integration resolve as follows, in dependency order.

| Revision | Source and decision |
| --- | --- |
| 31aebb4 | SCRUM-41 live-source baseline, Node and SQLite |
| 7c6e065 → 86897ce → c5946a8 | #2 Marketing and billing → #3 reporting and shared UI resolution → #4 automation workspace |
| 1703763 → 6fd4e64 | SCRUM-27 outbox → #6 integrates SCRUM-25 actions. Closed #5 (904af20) would introduce a competing dispatcher. Preserve separately. |
| 3c86306 + 4d05a8e → 72ec582 | #7 workflow builder and DND plus SCRUM-40 Marketing, shared suppression |
| e0601c8 → 03a7dd9 + handover → c59c29f | #8 cutover, #9 Contacts and inbox, #10 integrated billing handover. Do not replay earlier billing changes. |
| 774716e + c59c29f → 018e603 | SCRUM-44 SMTP and latest handover integrated on integration/scrum-44-39-test. Use this existing merge tree to retain conflict resolutions. |
| 16e7780 | Open #1 Next.js/PostgreSQL MVP overlaps booking, calendar, queues and deployment. Keep branch intact for separate parity review. No architecture switch. |

Git ancestry confirms all branch tips except #1 and #5 are in 018e603. Preserve original PRs pending approval.

## Host reconciliation on 24 December 2026, 14:43 UTC

Reviewed all 18 branches including this integration. PR #11 carries the compatible work. The active Ubuntu-1 systemd process used Node 22.23.5, detached at 018e60387150126c6e726ff1c61b0894261df400 with the private SSH origin. Its parents include SMTP 774716e and handover c59c29f. The 82-file index matched HEAD. Only the environment symlink and installed dependencies were ignored. The candidate adds release controls, tests and documentation without changing live application code.

The inactive dead-end main checkout (c98211f, separate origin) has local modifications and untracked source. All 37 non-ignored files matched the same paths at 31aebb4 byte for byte. Leave it intact. It holds active persistent data and configuration. Two historical test worktrees had only untracked npm caches. No new application source needs importing.

A local encrypted recovery archive at 14:42:15 UTC covers the deployed application, legacy tree, environment, service definitions, startup and rollback helpers, tunnel configuration directory and SQLite online snapshot. Verified archive checksum, decrypted membership and exact snapshot bytes. SQLite integrity passed and foreign key violations were zero. Root-only archive and separate key remain on the same machine. This does not establish off-host recoverability. The scheduled backup unit reported success at 03:00 UTC, before this release.

## Release hold

Production already ran 018e603 at inspection. This audit made no deployment. The external launcher, provider credential retrieval, systemd drop-ins and backup jobs are host configuration. Preserve them privately. The proposed receiver is not installed. Recheck drift and prepare a fresh independently recoverable backup before rollout. Require separate approval for merge and deployment. See [release gates](release.md).
