# Fenn CRM and landing pages

The Linux Compose stack runs the CRM on loopback 4310 and the public landing route service on loopback 4320. Keep the reverse proxy, TLS, Cloudflare Access and isolated admin host. Never expose the container ports to the internet or grant the CRM user a Docker socket. Only forward public hosts in the verified route map. No DNS changes are included.

## Moving to another host

1. Prepare a matching GitHub release and a Linux host with Docker Compose v2. Build on a separate runner using `docker build -t fenn-crm:VERSION .`. Export with `docker save fenn-crm:VERSION | gzip > fenn-image.tar.gz`. Transfer privately, verify its SHA-256 and use `docker load` on the new host.
2. Quiesce writes and workers before the final copy. Run the release backup and verify SHA256SUMS, SQLite integrity, foreign keys and business counts on an isolated restore. Copy the whole protected data directory including independent keys, replacing the database with the verified snapshot and excluding stale WAL and SHM files. Back up routes.json and pages together. Export the runtime configuration and provider keys separately via approved secret storage. The image contains no secrets or customer files.
3. Set FENN_VERSION, FENN_STATE, FENN_PAGES and FENN_CONFIG to the image version and absolute paths for the restored state directory, landing archive directory and private Node environment file. Grant UID 1000 access. Keep the environment file mode 0600. Include CRM_URL, Access settings, all existing provider settings and the approved sender. Start isolated with all delivery controls off. Never run two workers against one database.
4. Run `docker compose config --quiet` and `docker compose up -d --no-build`. Verify both health endpoints, owner login, preview pages, protected routes, contact counts and sender status. Rehearse provider-dependent submissions with delivery disabled. Switch traffic only after verification. Stop the replacement workers before rollback.

## Existing GitHub release host

On Ubuntu-1, systemd supervises two Docker containers using the same pinned Node runtime and read-only GitHub release mount. No image builds on the production server. The external credential loader runs as the service user before startup and passes settings through private tmpfs. The trusted adapter and service drop-ins are installed separately as root-owned files. The app never receives the host Docker socket. Keep the landing archive at /srv/fenn/landing-data and the existing persistent CRM state outside the code tree. Retain root-owned copies of the prior unit, guard and site configuration. The guard uses the container process ID when site.json has container enabled and still verifies the active release, database, delivery policy and authentication. A new release restarts the CRM. Restart the landing service under change control when its renderer changes.

To roll back, stop both containers before restoring the previous unit configurations, guard and site settings as a set. Reload systemd and start one copy of each service. Check health, queue and release revision. Do not overwrite current customer data with a stale backup.
