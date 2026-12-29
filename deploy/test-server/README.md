# Test server: install with Docker Compose

This folder installs Weft on one Linux server with Docker Compose: PostgreSQL 19, the Weft app, the MCP service, the Caddy edge proxy, and the `retain` and `work` commands. It is the setup of the test server (slice S13). CI runs the same install on a fresh Linux runner in every pull request (job "Test server install" in `.github/workflows/ci.yml`).

The public page [Install with Docker Compose](../../docs/site/content/docs/self-hosting/docker-compose.mdx) describes the same setup for any administrator.

| File                                   | What it is                                               |
| -------------------------------------- | -------------------------------------------------------- |
| `install.sh`                           | The install, and every upgrade. Run as root.             |
| `compose.yaml`                         | The services: `db`, `app`, `edge`, `retain` and `work`.  |
| `Caddyfile`                            | The edge: TLS, and the two headers the app trusts (S12). |
| `Dockerfile`                           | The app's image, built from the checkout.                |
| `weft-disk.sh`                         | Measures what Weft uses on the disk and records it.      |
| `weft-disk.service`, `weft-disk.timer` | Run the measurement every 5 minutes.                     |
| `compose.ci.yaml`                      | CI only. Never on a server.                              |

## Before you start

Check each point. Stop and ask the owner when one fails.

1. **The server.** Ubuntu 24.04 LTS, Ubuntu 26.04 LTS or Debian 12, with root access (sudo). Use one Weft instance per server.
2. **The tools.** Docker Engine from [Docker's repository](https://docs.docker.com/engine/install/), with the Compose and Buildx plugins (`docker compose version` and `docker buildx version` both answer). The host also needs `git`, `curl`, `python3`, `openssl`, `sha256sum`, `flock` and systemd. Node.js, PostgreSQL and Caddy run in pinned container images.
3. **Free disk.** At least 5 GB free on the disk that holds Docker's data (`docker info --format '{{.DockerRootDir}}'`, usually `/var/lib/docker`). Check with `df -h /var/lib/docker`. The install refuses to start with less, and changes nothing.
4. **Ports.** Check that TCP ports 80 and 443 are free (`ss -ltn 'sport = :80 or sport = :443'` prints no listener). Docker-published ports bypass normal ufw rules. On an Internet-reachable host without an effective firewall for Docker traffic, both ports become public as soon as the edge starts. Verify the intended exposure and any firewall rules before running the installer.
5. **The host name.** A DNS record (A, and AAAA if the server has IPv6) points the host name at the server's address. Use a **DNS-only** record so the edge sees the client's real address and can obtain its own certificate from Let's Encrypt. Anyone who looks up the record can see the server's address. Confirm this exposure before publishing the record and running the installer.
6. **An email address for Let's Encrypt.** The owner chooses it. Let's Encrypt sends notices about the certificate there.

## Install

Run as root, from a checkout of the repository at the commit to install (`main` unless the owner says otherwise). The two `read` lines ask for the host name and the email address for Let's Encrypt, so no value is written into a command:

```sh
git clone https://github.com/weftcrm/weft.git /opt/weft-src
cd /opt/weft-src
read -r -p 'Host name: ' site
read -r -p 'Email for Let'"'"'s Encrypt: ' email
sudo WEFT_SITE_ADDRESS="$site" WEFT_EDGE_TLS="$email" deploy/test-server/install.sh
```

The install refuses a `/opt/weft` that is a symbolic link, or that someone other than root owns or may write, and the same for each folder above it. It refuses too a `weft.env`, `compose.yaml`, `compose.override.yaml`, `Caddyfile` or `weft-disk.sh` there that is not a plain file owned by root that only root may write. On a later run it takes the host name and the email from `/opt/weft/weft.env`; to change them, edit that file.

The install:

1. checks the tools, the settings folder and its files, `weft.env` when it exists, and the values given on the command line, before it writes anything;
2. checks the free disk, and refuses before it starts anything when the disk has less free space than the cap: 5 GB on a new install, or the cap read from the database on a later run (the larger cap the owner authorised). An earlier run that stopped part way is taken up again: with no database yet, or a database before migration 0014, the cap is 5 GB;
3. writes the settings to `/opt/weft/weft.env`, readable by root only, with new random database passwords, `WEFT_AUTH_SECRET`, `WEFT_VAULT_KEY`, `WEFT_EDGE_SECRET` and a new `WEFT_COMPANY_ID`. A later run keeps every value already there. No value is printed;
4. builds the app's image with a dedicated Buildx builder and prunes that builder's cache after a successful build. It removes unused, untagged app images it can attribute to this installation;
5. starts PostgreSQL, creates the six roles and the database (`provision`), sets passwords for `weft_migrator`, `weft_runtime`, `weft_business`, `weft_jobs`, `weft_indexer` and `weft_assistant`, applies the migrations (`migrate`) and loads the example company (`load-fixture`). Loading it again keeps the company and its installation;
6. marks the disk budget as managed, pulls the edge's image and creates the containers and volumes of the app and the edge without starting them, installs the systemd timer `weft-disk.timer`, and records a first disk measurement. If it fails, the install stops: on a new install nothing else starts; on an upgrade, the app and the edge that ran before keep running as they were;
7. stops any running `app`, `mcp`, `work` and `retain` containers, applies the remaining migrations, starts the app, measures again once it is ready, and only then starts the edge and the other services. A changed `Caddyfile` recreates the edge container and keeps its certificate volumes. If the migrations fail or the new app does not become ready, those stopped containers remain stopped while PostgreSQL and your data are kept; fix the cause and run the install again. If the measurement fails, the install stops before it starts or restarts the edge;
8. checks that the app answers 403 to a request that bypasses the edge.

It ends with `install: Weft runs at https://` and the host name. Any other end is a failure: read the line before it.

Check from any computer, with the host name in `site` as above:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' "https://$site/stato"
```

It prints `200`. The first request can take a few seconds while the edge obtains its certificate.

## The first owner

Create an install code and give it to the owner only. It shows once, in a terminal, and the command refuses to run when its output goes to a file or a pipe:

```sh
sudo docker compose --project-name weft --env-file /opt/weft/weft.env -f /opt/weft/compose.yaml \
  exec --workdir /srv/weft/packages/core app node src/cli.ts install-code
```

The owner opens `/setup` on the host name (`https://` followed by the host name and `/setup`), types the code, and creates their account and their two-step sign-in. Clear the terminal afterwards. The code is valid 24 hours; a new one cancels the previous one.

## Mail

The installer generates `WEFT_VAPID_PUBLIC_KEY` and `WEFT_VAPID_PRIVATE_KEY` together in the root-only settings file. Keep them on upgrades. Only `work` receives the private key. The app sends the public key to browsers for push registration.

Without mail settings, `work` runs but sends no email. To turn mail on, **the owner** edits `/opt/weft/weft.env` (`sudoedit /opt/weft/weft.env`) and adds:

```sh
WEFT_SMTP_HOST=
WEFT_SMTP_PORT=
WEFT_SMTP_USER=
WEFT_SMTP_PASSWORD=
WEFT_SMTP_FROM=
WEFT_MAIL_ALLOWLIST=
```

Take the host, port, user and password from the mail provider's SMTP settings; for a provider that authenticates with an API key, `WEFT_SMTP_PASSWORD` holds that key. `WEFT_SMTP_FROM` is an address of a domain the provider has verified. `WEFT_MAIL_ALLOWLIST` lists, separated by commas, the only addresses Weft may write to. The owner types the password; never copy it into a chat, a ticket or a log. Then run the install again. To turn mail off, remove `WEFT_SMTP_PASSWORD` and run the install again. `work` also sends notification emails (S24), with links to the site address: the compose file gives it `WEFT_BASE_URL` from `WEFT_SITE_ADDRESS`, so there is nothing to add.

## Disk space

The default cap is **5 GB**. Only the PostgreSQL volume (`db`) and stored files (`file_objects`) count. Temporary uploads, proxy volumes, images, container layers, build cache and container logs affect host free space. Settings shows image, cache and log sizes for diagnostics.

Rerunning the installer updates the meter and applies migration `0051_disk_data`. It recalculates the last sample and clears any old block below the cap. The owner's chosen cap stays in place. No manual reset is needed.

The installer reserves the `weft-app:local` image tag, the `weft-test-server` builder and its Docker container and state volume. Use separate names for other projects. The builder configuration lives under `WEFT_HOME/buildx`.

The timer measures Weft's usage every 5 minutes. It skips a sample while the installer holds the disk lock. The database admits or refuses growth from the latest measurement:

- from the **alert** (the setting `WEFT_DISK_ALERT_BYTES` in `weft.env`, 4 GB unless changed), the owner sees a warning in Settings, under Disk space;
- at the **cap**, Weft refuses new records and uploads with a clear message. Reading and signing in go on, and so do the owner's deactivation of a person and reset of their two-step sign-in;
- beyond the cap and a **reserved margin** of 250 MB kept for signing in, Weft refuses every growth, signing in included. Reading goes on;
- writes resume when a measurement falls below the cap or the owner raises it above current usage;
- the install takes a **first measurement** before it starts the app and the edge, with the edge's image and the volumes already there, and a second one with the app ready before it starts the edge; a failed one stops the install; without a measurement, the database admits no new record or upload;
- when the latest measurement is **older than 15 minutes** (the timer stopped, or the measurement fails), Weft refuses new records and uploads until a measurement succeeds again. Reading and signing in go on.

This is an admission policy on measurements, not a limit the disk enforces byte by byte. Weft refuses new records, uploads and sessions from the latest measurement. It does not bound the bytes that the database (its write-ahead log included) or the logs write between two measurements, and the reserved margin does not either: it is the room past the cap in which sign-in is still admitted. The logs are bounded only per container, by Docker's rotation (3 files of 10 MB each).

Uploaded files are stored on the `file_objects` volume at `/var/lib/weft/files`. The app also mounts `file_tmp` at `/var/lib/weft/files/tmp` for an upload that has not been published. `retain` and `work` mount only `file_objects`. `retain` deletes a removed file's bytes and old notifications, and does not need mail settings, so it runs on a default install. `work` also runs with mail off.

The cap never grows by itself. Only a person whose role may change the disk cap raises it, in Settings, under Disk space: the ready role "owner" may, and every person who holds it. The new cap is at most what the disk holds by the latest measurement, less the reserved margin, which stays free. Every container keeps at most 3 log files of 10 MB.

Each measurement ends with a status: 0 below the alert, 10 past the alert, 11 at the cap, 12 beyond the margin. A non-zero status shows in `systemctl --failed`, and in the journal:

```sh
sudo systemctl status weft-disk.service
sudo journalctl -t weft-disk -u weft-disk.service --since today
```

To measure now: `sudo /opt/weft/weft-disk.sh measure`.

## Upgrade

```sh
cd /opt/weft-src && git pull
sudo deploy/test-server/install.sh
```

The install keeps the settings and the data, rebuilds the app, stops any running `app`, `mcp`, `work` and `retain` containers while PostgreSQL stays up, applies the new migrations, and starts the new services only afterward. If the migrations fail or the new app does not become ready, the stopped containers remain stopped while PostgreSQL and your data are kept; fix the cause and run the install again. Stop any separately managed app, MCP or worker processes before running it. It refuses to start when the disk has less free space than the cap in force: 5 GB, or the larger cap the owner authorised. It reads that cap from the running database: when the server has an instance (a `weft.env` or a database volume) whose database does not run or does not answer, the install refuses and asks to start the database first, rather than assume 5 GB.

The images of PostgreSQL, Caddy, Node.js and BuildKit are pinned by version and digest in `compose.yaml`, `Dockerfile` and `install.sh`. A changed BuildKit pin recreates the dedicated builder, preserves its state volume and removes the former image if this installer acquired it and no container uses it. Pre-existing images stay available to other projects. To move a pin, take the new tag's digest from Docker Hub, change it in the file, and run the install again. The images count in the disk cap: check their size (`sudo docker system df`).

During a long upgrade build, the disk timer keeps measuring the running instance and carries forward the last recorded cache size. The installer stores the candidate in a temporary archive, then takes the disk lock to publish the image and prune the cache. The full measurement resumes after publication. The timer service has 90 seconds to measure. `measure --wait` and installer lock waits have a 105-second limit.

## Stop, start, remove

The compose command, the same every time:

```sh
alias weft-compose='sudo docker compose --project-name weft --env-file /opt/weft/weft.env -f /opt/weft/compose.yaml'
weft-compose ps          # what runs
weft-compose logs app    # the app's log
weft-compose stop        # stop, keeping everything
weft-compose start       # start again
```

`weft-compose down` removes the containers and keeps the data. **`weft-compose down --volumes` deletes the database and the files for good:** run it only when the owner asks, in writing.

## Settings in `/opt/weft/weft.env`

Never print this file, and never copy a value out of it. It has one format, which the install, the measurement and Docker Compose read the same way: each line is empty, a comment starting with `#`, or `NAME=value`, with the name in capitals at the start of the line and a value with no space, quote, `#`, `$`, backslash or backquote. The install refuses a file with any other line, and says which. The names:

| Name                                                                                              | What it is                                                                                                                                                                                                     | Written by                             |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `POSTGRES_PASSWORD`                                                                               | the database superuser's password                                                                                                                                                                              | the install                            |
| `WEFT_MIGRATOR_PASSWORD`, `WEFT_RUNTIME_PASSWORD`, `WEFT_BUSINESS_PASSWORD`, `WEFT_JOBS_PASSWORD` | the ordinary role passwords                                                                                                                                                                                    | the install                            |
| `WEFT_INDEXER_PASSWORD`                                                                           | the indexer role password                                                                                                                                                                                      | the install                            |
| `WEFT_AUTH_SECRET`                                                                                | signs sessions; changing it signs everyone out                                                                                                                                                                 | the install                            |
| `WEFT_EDGE_SECRET`                                                                                | the secret the edge adds to every request (S12)                                                                                                                                                                | the install                            |
| `WEFT_COMPANY_ID`                                                                                 | the company of this instance; not a secret                                                                                                                                                                     | the install                            |
| `WEFT_SITE_ADDRESS`                                                                               | the host name                                                                                                                                                                                                  | the install, from the command          |
| `WEFT_EDGE_TLS`                                                                                   | the email for Let's Encrypt                                                                                                                                                                                    | the install, from the command          |
| `WEFT_DISK_ALERT_BYTES`                                                                           | the disk alert, in bytes; below the cap                                                                                                                                                                        | the install (4000000000)               |
| `WEFT_SALES_ACCEPTANCE`                                                                           | Sales checklist (internal: test server only)                                                                                                                                                                   | the owner, set to `1`                  |
| `WEFT_SMTP_*`, `WEFT_MAIL_ALLOWLIST`                                                              | mail                                                                                                                                                                                                           | the owner                              |
| `WEFT_PLUGIN_BROKER_UID`                                                                          | optional. First measured broker UID. When set, and the overlay directories are ready, `install.sh` also loads `compose.plugins.yaml` so the app and MCP can reach the launcher. Absent, plugin code stays off. | the operator, from the measured report |

## Measure the code-plugin barrier on the target

Use a clean checkout and run as the target administrator. The prerequisites
are Ubuntu 26.04 LTS, systemd, Docker Engine 29 with the systemd cgroup v2 driver
and built-in seccomp, Compose 5 and a root-owned Node 24 binary. The CPU,
memory and PID controllers must be available. The host pulls pinned compiler,
runtime and database images and fetches locked npm dependencies in a dedicated
network. The host needs no compiler, pnpm, new user or sudo policy.

Use the first of six consecutive unused numeric identities in place of `61000`
if needed. The first four are broker UIDs. The fifth is the test core UID and
GID, and the sixth is the broker GID.

1. Run the dry run from the merged S30 checkout.

   ```sh
   sudo deploy/test-server/plugin-barrier.sh --broker-uid 61000 --dry-run
   ```

   The dry run checks prerequisites. Its only possible write is creating the
   Ed25519 key at `/var/lib/weft-plugin-barrier/report.key` if absent. The key
   directory is root-owned with mode 700 and the key has mode 600. Save the
   public key JSON from standard output and check its fingerprint, printed on
   standard error. Keep the private key on the target. Never print or copy it.
2. Open a separate reviewed PR containing the public JSON as
   `packages/core/barrier/target-key.json`. Merge it and update the clean target
   checkout. For rotation, enrol a new `active` public key and keep the former
   public key in `retired`. Reports signed by a retired key are stale.
3. Run the full measurement from the checkout containing the reviewed key.

   ```sh
   sudo deploy/test-server/plugin-barrier.sh --broker-uid 61000
   ```

   The full run checks the committed key against the local private key before
   allocating resources. It has a 540-second deadline and bounded systemd
   cleanup. The disposable PostgreSQL listens on private loopback. The core
   connects by Unix socket. The run removes its own transient resources and
   leaves the pinned compiler, Node.js and PostgreSQL images in Docker's shared
   cache so other projects can use them. The target-mode canary uses an
   ephemeral key and passes its evidence in memory. The enrolled key signs the
   final verdict. The run uses no default builder cache. A passing run keeps
   the exact measured image under `weft-plugin-barrier-runtime:measured`.

   The network positive control is two containers on the internal barrier
   network. One listens and the other connects. The blocked probe uses the
   address that connection reached. The host does not accept that traffic, so a
   default-deny INPUT policy can stay in place. A failed run stores the failing
   check name in the signed report and prints a short address-free reason on
   standard error.
4. Open a reviewed PR containing the generated `packages/core/barrier/target.json`
   and `packages/core/barrier/target.md`. Commit the report before running
   `install.sh` from that checkout, or deploy from a separate reviewed checkout.

CI checks the Ed25519 signature, complete probe results, tested source tree,
Git ancestry and generated summary. Trust comes from the target's private key
and the reviewed PR that enrolled its public key. The summary records ptrace
attribution, including when host policy could explain the denial.

If cleanup leaves `previous_cleanup_incomplete`, stop the test service if it
is still active, then run `sudo deploy/test-server/plugin-barrier.sh --recover`
from the reviewed checkout. This retries only the bounded Weft cleanup. Keep
any failed report already written for review.

The Plugins section of Settings shows the release-evidence status. These
codes keep coded plugins off:

| Code                      | Reason                                                         |
| ------------------------- | -------------------------------------------------------------- |
| `barrier_report_missing`  | The approved report is absent.                                 |
| `barrier_report_failed`   | The target failed the suite.                                   |
| `barrier_report_time`     | Managed dates are invalid, out of range or span over 31 days.  |
| `barrier_report_stale`    | The runner source changed or the report key was retired.       |
| `barrier_report_tampered` | The report has no valid signature from an approved target key. |
| `barrier_report_mismatch` | The measured runtime configuration differs.                    |

Settings can read release evidence. Only the privileged launcher can compare
live host facts and broker identities. It refuses a changed host with
`barrier_report_mismatch`. Declarative plugins remain available.

For [managed verification](../../docs/site/content/docs/self-hosting/docker-compose.mdx#verify-an-externally-signed-report-on-a-managed-host),
keep the mount source at `/var/lib/weft-managed-barrier` across reboots. Obtain a
new signed report for each boot. It may cover up to 31 days from measurement.

### Optional plugin launcher

After the final target report is approved, check out the reviewed release that
contains it on that same host. Run the separate launcher installer as root.
Use its full release commit and the first broker UID from the measured report.
The host needs the measured Docker runtime image and the root-owned Node binary
from the barrier run. Reserve all six measured numeric identities for Weft.

```sh
release=$(git rev-parse HEAD)
sudo deploy/test-server/install-plugin-launcher.sh "$release" 61000
```

The command stages the committed release in a root-owned directory, verifies
its signed report, and enables `weft-plugin-launcher.service`. The unit checks
live host facts and the measured image before opening its socket. It shares the
barrier's launcher lock and creates the measured, bounded `weftplugins.slice`.
Running the normal installer does not install or start this privileged service.

Set `WEFT_PLUGIN_BROKER_UID=61000` in the root-owned `weft.env`, substituting
that same measured UID, and run `deploy/test-server/install.sh` again. The
optional Compose file gives the web app and MCP, and no other service, the
measured supplemental group (the first UID plus four). Both mount the launcher
channel directory read-only and the artefact store writable. They keep their
existing non-root identities and database roles. The channel directory survives
launcher restarts so the container connects to the replacement socket without a
remount. The Docker socket and the signing key stay on the host. This setup
expects rootful Docker without user namespace remapping of the measured group.

Expect only `sales_quotes_list` and `sales_orders_list` once the company has
assistants enabled and the matching official Vendite card enabled. Use the
existing remove-and-restore flow if Settings asks for a release restore. The
installer leaves the overlay off when the host directories are missing or
have the wrong ownership or mode. MCP hides plugin tools if the signed report,
launcher connection or artefact store fails its checks, and a plugin screen
that needs code answers `unavailable`. The rest of MCP and the web app keep
working.

The installer creates `/var/lib/weft-plugin-launcher/trust`, owned by root, and
the web app mounts it read-only. Put the public trust file for signed private
packages there as `private-plugin-keys.json`, readable by everyone and writable
by root. The launcher reads the same file for every job. Without it, private
packages stay off and only the code of the official release can run.

The web app gets the store and that file as `WEFT_INTERACTIVE_PLUGIN_STORE` and
`WEFT_INTERACTIVE_PLUGIN_KEYS`. With them it runs a signed private package on
every entry: interactive operations, contact tabs, record actions, flows,
documents and events. Do not give the web app `WEFT_PLUGIN_ARTEFACT_STORE`: it
selects the socket of a launcher that this server does not have. MCP has no trust
file and runs no private code.

The launcher runs a bundle only when the digest of the bytes it copied is
official, or when a signed review of exactly that digest is in the store. It
checks the signature of the reviewer, which covers the digest and names the
registered publisher. The signature of the publisher is checked when the package
is inspected. The launcher does not know which installation approved the package, and an old approved
package can run until its reviewer key is revoked or its publisher key is
removed from the trust file. It passes the input and output of a job through
its memory and never writes them.

When the launcher cannot prove that it removed a finished job, for example
because the disk is so busy that Docker does not answer in five seconds, it
closes and runs no code. The next request repeats the cleanup, one at a time and
at most once every ten seconds, and only for containers with the label of this
launcher. It works again only after the proof that nothing is left and that
Docker is no longer creating a container. A cleanup has ten seconds in all. A
job that waits for its start when the launcher closes ends without running, and
can be asked again. A job that already started runs to its end. Read when it
closed and when it worked again:

```sh
sudo journalctl -u weft-plugin-launcher --since today | grep 'weft launcher:'
```

`Docker did not answer in time` in that log means that the server was too slow.
The person was told to try again, unless the plugin had already started. If it
comes often, look at the disk.

Upgrade the launcher and the web app together. An older launcher refuses the
web app's request, and code plugins stay unavailable until both match.

To stop exposure immediately, stop `weft-plugin-launcher.service`. To remove
the mounts on the next install, remove `WEFT_PLUGIN_BROKER_UID` from `weft.env`
and rerun the installer. Stop the service before another target measurement,
then stage the newly reviewed release with the launcher installer before
restarting MCP with the matching release. The service keeps previous committed
snapshots under `/var/lib/weft-plugin-launcher/releases` for operator rollback.
Only remove a snapshot after confirming that the service unit no longer uses it.

### Shared image cache after the barrier run

These are approximate Linux amd64 sizes before layer sharing. The classic
store keeps unpacked layers. The containerd store also keeps the compressed
registry blobs. [Docker storage details](https://docs.docker.com/engine/storage/containerd/#disk-space-usage)

| Pinned input                                                                                     | Classic store | containerd store | Use                                         |
| ------------------------------------------------------------------------------------------------ | ------------: | ---------------: | ------------------------------------------- |
| `gcc:14-bookworm@sha256:5e927c284bf55a7dc796262e311a0703344f62f41f5621eb56843111b1d37e15`        |       1.44 GB |          1.95 GB | Compiles the barrier canary.                |
| `postgres:19.0-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241` |        470 MB |           635 MB | Same pin as Weft's Compose database.        |
| `node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8`  |        236 MB |           317 MB | Base layers of the measured plugin runtime. |

PostgreSQL is already part of Weft's Compose disk measurement, and the measured
plugin runtime shares its layers with the Node.js input. GCC is the main extra
disk use and sits outside Weft's managed disk budget. A pin bump leaves the old
pin in the shared cache until an administrator removes it the same way.

After the run and its evidence PR, confirm that no project on the host needs
the pin, including for a future deploy. Use the exact reference from that run's
checkout. For example, check the compiler pin for both running and stopped
containers.

```sh
pin='gcc:14-bookworm@sha256:5e927c284bf55a7dc796262e311a0703344f62f41f5621eb56843111b1d37e15'
sudo docker ps -aq --filter "ancestor=$pin"
```

Only if the check succeeds and prints no container IDs, remove that exact
reference in the same shell.

```sh
sudo docker image rm --no-prune "$pin"
```

## Assistant endpoint

The edge forwards `/mcp` and its protected resource metadata to an internal
process with only the assistant database role and no mounted storage.
OAuth and review pages use the web service. Enable assistants in Settings
and allow a role before connecting a person with two factors. Both consent
levels currently expose only reads. Public clients must support PKCE and
dynamic registration. A read already executing when access is revoked can
finish against its original statement snapshot.

See the [phone checklist](../../wiki/push-acceptance.md) for verified combinations.
To rotate VAPID keys, stop the app and worker and back up the root-only settings.
Remove both VAPID settings together and rerun the installer. Remove old
subscriptions from Notifications and enable each device again. The browser
replaces a subscription tied to the previous key. The worker reports delivery
failures by provider and status only and removes devices on 403, 404 or 410.
