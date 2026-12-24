# Fenn CRM release and recovery

GitHub faith-nte/fenn-crm is the release authority. Keep Node, SQLite and one scheduler. Defer Docker until development is complete. See [reconciliation](reconciliation.md) for the initial release hold.

## Change control

1. Fetch origin and start a feature or bug-fix branch in a fresh worktree from origin/main. Never develop on Lightsail.
2. Install locked dependencies with npm ci --ignore-scripts. Use the verified production Node version (verified on 24 December 2026 as 22.23.5), disposable SQLite, synthetic fixtures and mocked transports. Run npm test and bash ops/test-release. Review the staged diff and scan for secrets and runtime data.
3. Commit and push only the topic branch. Open a PR to main with Jira references, regression evidence, migration plan, recovery point and rollback steps. Review and rerun CI after updates. Any emergency server patch must be captured as a sanitized source diff and reconciled through this same PR process before the next release.
4. Require owner approval before merging. Configure main protection to require a PR, regression and review, dismiss stale approvals and disallow force pushes. Provision an independent reviewer before requiring a second account. Keep the Contacts baseline commit reachable for CI. Use a merge commit for this integration.
5. Obtain separate deployment approval for the resulting full main SHA. Dispatch Approved Lightsail release on main. The workflow checks the merged PR, reviewer gate and current SHA, repeats tests and waits for environment approval. Record the SHA, run, health evidence, backup reference and decision in Jira. Never enable billing or delivery as part of an application rollout.

## Initial host audit and backup gate

Identify the active unit, process working directory, executable and Node version. Inspect the redacted remote, branch, HEAD, history, staged and unstaged changes and untracked/ignored paths locally. If Git metadata is absent, compare source hashes to a clean export of the recorded deployment. Include worker scripts and static assets. Keep private paths and raw diffs on the host until reviewed. Reconcile source differences through the integration PR.

With restrictive permissions and encrypted staging, capture the application including local edits, unit files, scheduler, proxy, tunnel, environment and key material. Separate keys and configuration from database storage with independent access controls. Use the SQLite online backup API or .backup to snapshot crm.sqlite consistently with WAL. Include other persistent files. Encrypt before off-host transfer to the approved private versioned destination. Verify checksums, permissions, retention and recovery access. Record only redacted backup IDs and UTC times.

Restore into an isolated encrypted location with egress and workers disabled. Check integrity_check and foreign_key_check, compare counts and stream key comparisons for contacts, subscriptions, Stripe identities, preferences, templates, workflow versions, delivery ledgers and settings. Rehearse startup migrations twice and check old-code compatibility. Preserve the original recovery point. Abort on drift, missing keys, unverified backup or incompatible rollback. Never upload production data to Actions.

## Provisioning status on 24 December 2026

GitHub production accepts one branch (main) and zero tags. No environment credentials were installed. The private repository settings did not offer required reviewers or an administrator bypass control. The deployment workflow must fail closed until reviewer protection is available and verified. Keep main review enforcement on the setup checklist. Do not treat a manual workflow dispatch as approval.

The live service starts through a host-specific launcher outside the Git checkout. Its environment symlink, SMTP environment, credential retrieval and SQLite location depend on directories from prior deployments. Preserve these directories and all service overrides. Before enabling automated releases, rehearse the launcher against a staging release with independent data, mocked providers and the same working-directory convention. Confirm the service process actually follows the release link. No host layout change is approved by this document. Do not run builds or tests on the live instance.

CI checks tracked paths against .gitignore as well as synthetic filenames. This catches forced additions matching those rules. Review file contents for embedded secrets separately. CI uses GitHub-hosted runner minutes. Confirm the private account allowance and backup storage charges before enabling recurring work. No new compute instance is required for this review.

## One-time provisioning, pending approval

* Configure the production GitHub environment for main only, required owner reviewer and no administrator bypass. Scope LIGHTSAIL_HOST (variable), LIGHTSAIL_KNOWN_HOSTS (independently verified host pin) and LIGHTSAIL_DEPLOY_KEY (secrets) to that environment. Keep all application secrets on the host. The workflow fails closed without reviewer protection.
* Review the proposed /srv/fenn layout against the existing unit before adoption. Install ops/receive-release outside the checkout as a trusted forced command for a restricted fenn-release SSH key with forwarding and PTY disabled. Use a read-only GitHub credential for source, the canonical HTTPS origin and an external persistent CRM_DATA_DIR. Keep the environment file, encryption keys, logs and backups outside releases. Seed current as a symlink to the verified prior releases/<sha>. Never point the unit at an empty data directory.
* Provision trusted executable hooks outside source under /srv/fenn/hooks. preflight receives previous and candidate paths and must verify a fresh backup, compatible migration, free space, persistent paths, disabled outbound side effects and rollback readiness. restart must restart the verified service with one scheduler. verify receives the expected absolute release path and must check the actual process directory, active unit, bounded retries on loopback /health with ok true, owner access, database readiness and queue state. Return nonzero on failure. Keep customer data and secrets out of output. Rehearse on staging before installing. These site-specific hooks are deliberately unconfigured until the actual host is inspected.
* The receiver serializes deployments, checks main, installs locked packages in a new directory, switches the symlink atomically and logs verified SHAs. A failed restart or verification switches back and rechecks the prior release. A failed preflight leaves current untouched. Investigate any interrupted or ambiguous run on the host before retrying. Retain failed releases for review.

## Recovery

Pause outbound workers and restrict writes. Confirm the recorded prior SHA and configuration. If automatic recovery did not complete, atomically repoint current to the prior verified release, restart and repeat the checks. Escalate if verification still fails. Never automatically overwrite SQLite. If schema recovery is necessary, preserve the failed state, reconcile intervening writes and provider events and obtain explicit approval for a coordinated restore of the verified snapshot and matching keys. Check deduplication and pending jobs before re-enabling a single sender. Record the rollback SHA and outcome in Jira.

Review SCRUM-39 handover and SCRUM-44 SMTP together. Dedicated SMTP supersedes automated Gmail delivery. Personal Gmail remains separate. Verify provider overlap, consent, DND, portal and billing permissions independently. Keep live tests disabled.
