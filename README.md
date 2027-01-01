# Netwatch

Network monitor with a live server diagram. No dependencies and no build step — Node 22+ and `node server.js`.

![The Netwatch dashboard: a live diagram above monitored hosts, infrastructure and the event log](docs/netwatch-dashboard.png)

Each parent's hosts are drawn as a wrapped block rather than one long row, so a switch with five hosts under it is three across and then two, at every width. Narrow the window and the panels stack; the diagram keeps the wrap instead of stretching:

![The dashboard at 540 px: the panels stack and the diagram keeps its size, scrolling instead of shrinking](docs/netwatch-narrow.png)

The drawing is never scaled below its own size: a window too small for it scrolls, and a window with room to spare grows the whole drawing, so a name is never smaller than the 13 px it is set in.

## Run

```bash
node server.js
```

Then open <http://localhost:3000>. The page receives state over SSE, so it updates without a reload.

`node server.js --check` validates `network.json` — ids, names, kinds, parents, cycles, check targets, the external heartbeat, webhook targets and maintenance windows — and exits non-zero with every problem it finds, without starting a server. A normal start prints the same problems on stderr and keeps running. It also warns when the file holds a webhook or heartbeat URL or an SNMP community that others can read; `NETWATCH_CONFIG_TEMPLATE=1` says the file is a template that is not in use yet, which is how `install.sh` checks the copy it is about to install `0640` (the installed copy is the one whose mode is reported).

`node server.js --probe` runs every configured check once, live, and prints one line per host — the answer and latency, or the error — then exits non-zero if any host failed. It opens no port and sends no alerts, so it answers "did I point this at the right thing" before a daemon exists.

`node server.js --snmp-walk <node>` asks an SNMP host for every object under the standard MIB-II root (`1.3.6.1.2.1`), one GETNEXT at a time, and prints each OID and value. It stops at 100 objects, so pass a narrower root as the second argument — `--snmp-walk nas-01 1.3.6.1.2.1.25` — when the answer is longer. Like `--probe`, it talks to the device in demo mode too. Values print as the agent sent them — text in quotes, binary as `0x…`, counters in full — so a MAC address is not shown as a name. Use it to find the OIDs worth reading; the check itself reads only `sysUpTime`, `sysName`, `sysDescr` and the extra OIDs a check names. The same walk is the **Walk OIDs** button in a host's edit dialog: it lists the saved check's OIDs and values. Click a line to copy its OID, or use **Copy all** for every line, so they can be pasted into the config without a shell. **Add** on a line takes that OID into the check: the reading form in the dialog opens with the OID filled in, and the label you type saves it to `network.json` in place. The same form opens empty from **Add** beside the check's readings, so a reading can be added while the host is unreachable and no walk can run. The readings each have **Change** to type another OID, **Limit** to set or clear the number it warns above, and **Remove** to take it out of the check.

`node server.js --version` prints the build's version and exits before any config is read, which is the one question a host whose service will not start can still answer.

Environment overrides:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `MODE` | config `mode` | `demo` or `live` |
| `CONFIG` | `network.json` | Config file path |
| `JOURNAL` | `netwatch.journal.json` next to the config | Journal path |
| `NETWATCH_WEBHOOK` | config `alerts.webhook` | Webhook override, so the URL can stay out of the file |
| `NETWATCH_WEBHOOK_FORMAT` | `json` | Body format for `NETWATCH_WEBHOOK`: `json`, `slack`, `discord`, `ntfy` or `gotify` |
| `NETWATCH_HEARTBEAT` | config `heartbeat.url` | External heartbeat URL override, so the token in the URL can stay out of the file |
| `NETWATCH_SMTP_PASSWORD` | — | Password for `alerts.email`; the one alerting secret that only lives in the environment |
| `NETWATCH_SNMP_COMMUNITY` | `public` | Default community for SNMP checks that do not set one |
| `NETWATCH_TOKEN` | — | When set, every read of monitor data and every change must send `Authorization: Bearer <token>`; the page gets an HttpOnly cookie from that request so the event stream and reloads work |
| `NETWATCH_READ_TOKEN` | — | When set, reads also accept `Authorization: Bearer <read token>` or its cookie; changes still need `NETWATCH_TOKEN`, and are refused when only this token is set |
| `NETWATCH_CONFIG_TEMPLATE` | — | `1` says this config is a template, not one in use: `--check` skips the world-readable warning for it |

Every change — add, edit, move, remove, mute, test alert, schedule maintenance, import a config — has to send `content-type: application/json`, and a change whose `Origin` names another site is refused with 403. That stops a page on some other site from rewiring the monitor through a form post.

Setting `NETWATCH_TOKEN` in the settings file locks both the buttons and the data. Every read of monitor data — `GET /api/state`, `/api/history`, `/api/config/history`, `/api/config/download`, the event stream and `/metrics` — needs `Authorization: Bearer <token>` or the cookie the server sets after accepting that header. Every change needs the header itself: a change with only the cookie is refused, so a page on another site cannot ride a session this browser already has. The cookie is `HttpOnly`, `SameSite=Strict` and holds a value derived from the token, not the token. The dashboard asks for the token once per tab, keeps it in session storage, and opens the event stream after the first request has set the cookie, so a reload keeps working through the cookie. `NETWATCH_READ_TOKEN` adds a token that only reads, so Prometheus, a wall display or a script can see the data without the right to change anything: reads accept either token, a change still needs `NETWATCH_TOKEN` in the `Authorization` header itself, and the read token, a cookie alone or no token is refused. With only `NETWATCH_READ_TOKEN` set, the host is read-only and every change is refused. When both are set, use different values: the same value for both lets the read token change things too. The dashboard files themselves stay open, because the page that asks for the token has to load first. A start that binds anything other than loopback with neither token set says so on stderr, and the dashboard carries an `open to the LAN · no token` chip until one is set. With a token set, a Prometheus scrape sends it with `authorization: { credentials: ... }` in its scrape config; without one, `/metrics` stays open. Before exposing the port beyond the LAN, put it behind a Cloudflare Tunnel with Cloudflare Access (or an equivalent proxy that authenticates users). The guard trusts the browser's `Sec-Fetch-Site` when it is present, so a reverse proxy that rewrites `Host` — nginx's `proxy_pass` default, and most managed previews — does not make the dashboard refuse its own buttons; a client that sends no such header falls back to comparing `Origin` with `Host` or `X-Forwarded-Host`.

## Configuration

`network.json` holds the title, mode, poll interval, timeout and the node list. The diagram lays itself out from `tier` and `parent`, so the config is the whole topology. Dashboard edits are written back through `network.json.tmp` and a rename, so an interrupted save swaps in the old file rather than a half-written one — the same way the journal is written.

A hand edit is picked up without dropping the service: `sudo systemctl reload netwatch`, or `kill -HUP <pid>` for a process started some other way. The reload runs the same checks `--check` runs and only adopts the file when they all pass — a file that fails them is reported on stderr and the config in use stays, so a typo cannot take the diagram down. Nodes, their names, parents and checks, the title, `pollMs`, `timeoutMs`, `mode`, the alert settings, the external heartbeat and the maintenance windows all change on a reload: the loop reschedules its hosts on the new interval and keeps their counters, and a mode change starts every host over, because numbers a simulation invented say nothing about a real device. An env `MODE`, `NETWATCH_WEBHOOK` or `NETWATCH_HEARTBEAT` still outranks the file and is never written back over it. `POST /api/reload` does the same reload from the dashboard's **Reload config** button, and answers with what was adopted, or with the problems that stopped it.

```json
{
  "title": "Home Lab",
  "mode": "demo",
  "pollMs": 5000,
  "timeoutMs": 3000,
  "nodes": [
    { "id": "fw", "name": "edge-fw", "kind": "firewall", "tier": 1, "detail": "OPNsense" },
    {
      "id": "nas",
      "name": "nas-01",
      "kind": "storage",
      "tier": 2,
      "parent": "fw",
      "check": { "type": "snmp", "host": "192.168.1.20", "community": "public", "slowMs": 60 }
    }
  ]
}
```

A node without `check` is drawn but not monitored, which is how routers and switches that only carry the diagram are represented. A switch can carry a check too — its edit dialog offers the same types — and adding one moves it into the monitored list, which is what watching the switch itself means.

### Check types

| `type` | Fields | Online when |
| --- | --- | --- |
| `tcp` | `host`, `port` | the TCP connection opens |
| `http` | `url`, `expect` | the response status is below 400, and matches `expect` if set |
| `ping` | `host` | one ICMP echo reply arrives |
| `snmp` | `host`, `port` (`161`), `community` (`public`), `version` (`2c` or `1`), `oids` (label to OID or `{oid, above}`, optional) | a GET for `sysUpTime`, `sysName`, `sysDescr` and the extra OIDs returns; name, description and extra OIDs show on the card hover |
| `dns` | `host`, `server` (the host's own resolver), `expect` (one address) | the nameserver returns an address, matching `expect` if set |

Every check accepts `slowMs`, the latency above which the host is shown as degraded instead of online. It defaults to 90 ms in `network.json`; hosts added from the dashboard get 120 ms (tcp, ping), 100 ms (dns), 150 ms (http) or 200 ms (snmp).

An `snmp` check can read OIDs of its own, each with a label. They ride in the same GET as the fixed three, and each label and value appears on the card hover:

```json
{ "type": "snmp", "host": "192.168.1.20", "oids": { "temp": "1.3.6.1.2.1.99.1.1.1.4.1" } }
```

Up to 10 labels, each 1 to 24 characters. **Add** beside the check's readings takes a label and an OID from the keyboard, and **Add** on a walk line opens the same form with that OID filled in, so finding an OID and reading it are the same visit; a label the check already uses, or an OID it already reads, is refused with the reason. The host dialog lists the readings the check already makes, before any walk: **Change** asks for the OID to read, **Limit** sets the number it warns above — or clears it when the field is empty — and **Remove** takes it out of the check, so a mistyped OID or a wrong limit is fixed without a hand edit, even when the host is unreachable. Each reading shows the value the check last read and how old that answer is, so one the device does not hold says `no answer` instead of looking like a good reading. A check that fails keeps these values and marks their age `last check failed`, and a value over its limit is amber, so the reading that needs a look is the one that stands out. A limit stays with its label across a change, because it is what the card warns about. The host dialog keeps the whole map — limits included — when it saves its own fields.

An entry can also carry a limit. The OID's value must be a number: a value above the limit marks the host degraded at once, and the degraded alert follows once it has stayed above for `alerts.degradedMs` (15 minutes by default).

```json
{ "type": "snmp", "host": "192.168.1.20", "oids": { "temp": { "oid": "1.3.6.1.2.1.99.1.1.1.4.1", "above": 70 } } }
```

A value that is not a number, such as text or a MAC address, never crosses a limit.

`http` checks also take an `expect` block, for services that answer 200 with a maintenance page:

```json
{ "type": "http", "url": "https://192.168.1.21/health", "expect": { "status": 200, "contains": "\"status\":\"ok\"" } }
```

Both keys are optional: `status` must match exactly, and `contains` must appear in the first 64 KB of the body. Without `expect`, any status under 400 counts as online. Only `http` checks take it, and the dashboard preserves a hand-written block when it edits the host.

A `dns` check asks a nameserver for a name, which is the failure a `tcp` check on port 53 cannot see: the socket opens and nothing answers. Add a `slowMs` like any other check, and `expect` when the address matters — a Pi-hole that resolves to the wrong thing is as broken as one that does not answer:

```json
{ "type": "dns", "host": "nas.lan", "server": "192.168.1.5", "expect": "192.168.1.20" }
```

Both have a field in the host dialog's DNS check — the nameserver it asks, and the address it must resolve to — and both are optional there: leaving one empty is how you take it off the check. Turning the check into another type drops them.

Without `server` the host's own resolver is asked, which is what the dashboard's **DNS lookup** type adds. A check that has to name its resolver is a hand edit, and reloads like any other.

An `https` check also reads the certificate it was served: with 14 days or less to expiry the host is shown as degraded rather than online, because a renewal is still possible and an outage is not. A `cert` alert goes out when the certificate enters that window, and a `renewed` alert follows when a later check finds it outside again; both messages say how many days are left or how long ago it expired. `tlsWarnDays` on the check moves that threshold, the card says how many days are left, and the remaining days appear as `netwatch_tls_expiry_days` in `/metrics`.

A failed check is retried once after 300 ms before a host is shown as offline, so a single dropped packet does not raise an alarm. The cost is that a real outage is shown about one timeout later. A `down` message goes out only after `alerts.downAfter` failed checks in a row — two by default — so a host that misses one poll and answers the next sends nothing. A host can set its own count of failed checks in the host dialog, which overrides the default for that host.

`ping` shells out to the system `ping`, which inside a container needs `CAP_NET_RAW`:

```bash
docker build -t netwatch .
docker run --cap-add=NET_RAW -p 3000:3000 \
  -v "$PWD/network.json:/data/network.json" \
  -v "$PWD/data:/data" \
  netwatch
```

The image is `node:26-trixie-slim` (pinned by digest, so the same version keeps building the same image) plus `iputils-ping`, and it runs as the unprivileged `node` user with `cap_net_raw` set on the `ping` binary rather than on the container — Docker's default capability set already includes `NET_RAW`, so `--cap-add=NET_RAW` is only needed on runtimes that drop it. Mount `network.json` writable and a directory for the journal so both survive a rebuild; the image runs as uid 1000, so the mounted config has to be writable by that id, and `data/` has to exist before the first run because Docker creates a missing bind-mount directory as root. Without a container, `netwatch.service` runs the same thing under systemd: copy the app to `/opt/netwatch` and the unit to `/etc/systemd/system/`, create a `netwatch` user, then `systemctl enable --now netwatch`. It grants only `CAP_NET_RAW`, keeps the rest of the filesystem read-only and restarts on failure: `ProtectSystem=strict` leaves the app directory writable, and the unit is rendered with the directories `CONFIG` and `JOURNAL` point into when those are moved out of it, because a config the dashboard cannot save and a journal that cannot write are failures with nothing on screen to explain them. A restart policy only sees an exit, so a process whose event loop has wedged keeps running; that failure is reported from inside the process instead, by the `blind` alert below. That the sandbox fits is not left to reading the unit: CI boots it under real systemd in a container, saves a host from the dashboard, writes the journal and answers a live ping inside it, so the flags are exercised rather than asserted (`tests/systemd.test.sh`).

## Install as a service

On a host with systemd, `install.sh` does the whole install: it checks `network.json`, copies the app to `/opt/netwatch`, creates the `netwatch` user, installs `netwatch.service`, enables it at boot and waits for `/healthz` to answer (an open probe that returns only the version, so it works when a token locks the state endpoint). When the config has `ping` checks it probes them once, live, and warns — without failing — about the ones that do not answer, which is the difference between `ping` being installed and `ping` working: a missing binary, one without `CAP_NET_RAW`, or a host that is simply down. It needs root and a Node 22+ at `/usr/bin/node` (a node installed elsewhere is linked there). Re-running it upgrades the code and restarts the service, keeping the existing `network.json` and journal. `APP_DIR`, `UNIT_FILE`, `ENV_FILE`, `SERVICE_USER`, `SERVICE_GROUP`, `PORT` and `NODE` can be set in its environment, which is how packaging installs it somewhere other than `/opt/netwatch` and how `--uninstall` is pointed at such an install.

Settings the unit needs — `MODE`, `CONFIG`, `JOURNAL`, `NETWATCH_WEBHOOK`, `NETWATCH_WEBHOOK_FORMAT`, `NETWATCH_HEARTBEAT`, `NETWATCH_SMTP_PASSWORD`, `NETWATCH_SNMP_COMMUNITY`, `NETWATCH_TOKEN`, `NETWATCH_READ_TOKEN` — belong in `/etc/default/netwatch`, which the unit reads and `install.sh` creates once and never rewrites, so they survive an upgrade that replaces the unit. It is created `0640`, owned by `root` and the service group, because a webhook or heartbeat URL in there can carry a token; an existing file that is world-readable is tightened to `0640` on the next run, while one that is already stricter is left alone. `HOST` and `PORT` are deliberately not set there: the unit itself pins `HOST=0.0.0.0`, and `install.sh` renders the port into that line and then waits for the service on it, so moving it is `sudo PORT=8081 ./install.sh`. A settings file that sets either is reported, because the unit's own line would override it. A `CONFIG` or `JOURNAL` moved out of `APP_DIR` is added to the unit's `ReadWritePaths=` on the next run, so the dashboard keeps saving and the journal keeps writing; one under `/home` cannot work at all, since the unit hides that tree, and the install says which path is the problem.

The banner `install.sh` prints ends with the version the service reports, and `GET /healthz` (no token needed) and `GET /api/state` carry the same `version` — the one in `package.json`, which matches the `v*` tag that was installed — so `curl -s http://127.0.0.1:3000/healthz` answers "which build is on this host" after an upgrade. The version the host was serving before the restart is read first, so an upgrade says what it replaced (`was 1.0.0`) and a checkout older than the running build warns about the downgrade instead of looking like a normal upgrade. The installed version is also written to `/opt/netwatch/VERSION`, which still reads when the service does not start.

`network.json` is installed `0640` for the same reason the settings file is: it can hold `alerts.webhook`, `heartbeat.url` and SNMP communities, and the service account is the only reader it needs. A config that others can read is not changed behind the operator's back — the install says which setting is exposed and how to close it.

```bash
sudo ./install.sh
```

`install.sh` can fetch the release itself, so the host needs neither a checkout nor git: copy the one script over, and it downloads that tag's source and installs it.

```bash
sudo ./install.sh --latest           # the newest release
sudo ./install.sh --release v1.7.0   # that tag, or 1.7.0
```

With no option it installs the directory the script is in, which is what a checkout has; a script on its own has no checkout beside it, so it installs the newest release instead. A host that already has the version the release names is left alone — `--force` installs it again — and the service is not restarted just to install the code it is already running.

Both fetch anonymously, so the host needs no account. `--latest` names the newest release rather than the newest tag: the tag comes from the GitHub API's release endpoint, falling back to the tag list only for a repository that publishes no releases. A tag cut after the last release is therefore not what it installs — name that one with `--release`. `NETWATCH_TARBALL` installs an archive already on disk or at a URL rather than fetching one, which is how an air-gapped host gets the code; `NETWATCH_DOWNLOAD_BASE` and `NETWATCH_API` point both fetches at a mirror or a fork. `--release` names a tag, but the version that installs is the one inside the archive, so an archive holding a different version than the tag names is reported instead of being passed off as that release. The install runs as root, so pin `--release` rather than `--latest` where the version matters.

From a machine that can clone the repo, the same thing in one line:

```bash
d=$(mktemp -d) && git clone --depth 1 https://github.com/johndevious/netwatch.git "$d" && sudo "$d/install.sh"; rm -rf "$d"
```

That installs whatever `main` is at the moment, which is the opposite of a pinned build. For a specific release, check the tag out first — the version in its banner is the version that tag was cut at. The first line clones only when `netwatch/` is not a checkout yet; the `fetch` and `checkout -f` then put that tag's files over whatever is there, so re-running it upgrades the directory instead of stopping because it already exists, and a hand-edited copy is overwritten rather than refused:

```bash
test -d netwatch/.git || git clone --depth 1 https://github.com/johndevious/netwatch.git netwatch
git -C netwatch fetch --depth 1 origin tag v1.7.0
git -C netwatch checkout -f v1.7.0
sudo ./netwatch/install.sh
```

Removing it is the same script:

```bash
sudo ./install.sh --uninstall
```

That stops and disables the service and removes the unit, `/opt/netwatch` — `network.json` and the journal are inside it — the settings file and the account `install.sh` created, forced with a line saying so if something still holds that uid after the service stops. The account it removes is the one it makes: a system user, homed at `APP_DIR`, with a nologin shell and the service group as its primary group. Anything else is left alone with a warning naming what it expected, the `APP_DIR` to re-run with and the `userdel` to run yourself — an account that was on the host before netwatch, and netwatch's own account when `--uninstall` runs with a different `APP_DIR` than the one it was installed with. Copy the config out first if it took you a while to write.

## Run in Docker

The image builds from this checkout, and every `v*` tag publishes it to GHCR under the repository's own name — here `ghcr.io/johndevious/netwatch`, which `1.1.7` is the first release at:

```bash
docker build -t netwatch .
docker run -d --name netwatch -p 3000:3000 -v netwatch-data:/data netwatch

docker pull ghcr.io/johndevious/netwatch:1.7.0
docker run -d --name netwatch -p 3000:3000 -v netwatch-data:/data ghcr.io/johndevious/netwatch:1.7.0
```

`1.1.6` and earlier went out before that name was fixed, so their images sit one path deeper and stay pullable there: `docker pull ghcr.io/johndevious/netwatch/netwatch:1.1.6`. Either way the package is private by default, so a pull needs `docker login ghcr.io` until its visibility is changed in the package settings; without a login it answers 401 whatever the name.

A `v*` tag only goes green when the published image pulls anonymously, so the package has to be made public before a release can pass — a push that reached GHCR is not a release a host can pull. The `latest` pointer moves only for the tag `releases/latest` names, or for a tag whose own release is still to be made, so re-running an older tag's image job leaves it where it is instead of dragging it back; the run then checks that the pointer carries that tag's own images rather than merely answering. It also goes green only when the tag has a published release that `releases/latest` names: `--latest` reads that endpoint, so a tag whose release entry is missing stays red until it is created, and an entry naming an image that does not exist would break a pull — make the entry once the image is up, then re-run the job. A tag now publishes one image for `linux/amd64` and `linux/arm64`, so a Pi or an ARM NAS can pull it too; `1.1.7` and earlier are amd64 only. Before the build, a step asks the registry which architectures the digest the Dockerfile pins actually carries, because a digest can be one architecture: that builds on an amd64 runner and fails the arm64 half of a tag minutes in, after the release is cut. After the checks, the arm64 entry of the index is pulled and started under emulation too, so the first ARM host is not the one that finds out whether it boots.

`network.json` and the journal live in `/data`, which is a volume: the image seeds it with the demo config on first run, and a container recreated with the same volume comes back with its config, history and mutes instead of starting over. The code is in `/app`. Everything in the environment table is a plain variable, so `docker run -e MODE=live …` works the same way the settings file does.

The container runs as the unprivileged `node` user, with `cap_net_raw` set on the `ping` binary rather than on the process — which is why the image installs `iputils-ping` and `libcap2-bin`.

## Demo vs live mode

- `"mode": "demo"` simulates every check, so the dashboard can be explored without touching real devices. Per-node knobs live under `check.demo`: `base` sets typical latency in ms, `outage` simulates an outage window in seconds, `sysName` and `sysDescr` fill in the SNMP name and description, and `tlsDaysLeft` gives the host a certificate that many days from expiry.
- `"mode": "live"` runs the real TCP, HTTP, ping and SNMP checks against the configured addresses.

The **Demo data** badge in the header switches modes (`POST /api/mode`): it writes `mode` to `network.json` and the running loop changes at once, so the demo a fresh install starts on is one click from watching real devices, and one from going back. Every host starts over across a switch — its counters, sparkline and 24-hour buckets — because a simulated uptime is not evidence about a real device. The demo loop also polls faster, so `/api/state` reports the interval actually in use. An env `MODE` (`MODE=live node server.js`) still outranks the file, and the badge refuses to change a mode it could not make stick.

Hosts added, edited or removed from the dashboard are written back to `network.json`, so the file stays the source of truth in both modes.

Each host row has four actions: **history** opens that host's last 30 days as a grid of hourly cells with slow hours outlined in blue, with its 24h, 7d, 30d and since-start figures; **edit** opens the node dialog filled with that host; **mute** silences it for 30 minutes; **×** stops monitoring it and asks for confirmation first. The row shows `% 24h`, `% 7d` and `% 30d` under its latency, and **Worst first** in the panel header orders hosts by lowest uptime first instead of by status. The dialog carries the name, check type, address, port, SNMP community, the two DNS fields, the note, the parent and **Down after** — how many failed checks in a row before a down alert goes out for this host, from 1 to 10, with the alert setting's own default shown when the host does not set one; clearing the field hands the host back to the alert setting. Editing a host re-points it at a different target, so its counters, sparkline and 24-hour buckets start over, while an edit that only changes the note, parent or down count leaves the check and its history alone, and an untouched SNMP community survives the edit.

The same dialog adds and edits every node: **+ Host** opens it on a host and **+ Infrastructure** in the other panel header opens it on a switch; pick Switch, Firewall or Cloud/WAN, a name and a parent, and it appears in the **Infrastructure** panel with a parent dropdown. Rows in that panel (and the host dialog) can be reparented at any time — the diagram re-tiers itself, and the alert grouping follows the new parents. Each infrastructure row also has an **edit** action: the same dialog for its name, kind, note, parent and an optional check, so a typo is a fix rather than a remove-and-re-add and a switch you want to watch does not have to be entered twice. **No check** in either dialog is how a node goes back to being diagram-only.

![Editing the pi-hole host in the node dialog](docs/netwatch-edit-node.png) The dialog's Attach-to list and the parent dropdowns leave out the node itself and anything below it, so the tree cannot be made circular.

Removing a node opens a dialog: with nothing attached it is a plain removal, and with children it asks whether to **keep children** (they move up to the removed node's parent) or **remove all** of them with it. The server answers a removal that would orphan children with a 409 rather than guessing.

## Keyboard

Every monitored host is a button in the drawing: Tab moves through the cards in the order they are drawn, and Enter or Space on one selects that host's row in the list below, exactly as a click does. A node without a check — the WAN cloud, a switch that only carries the diagram — has no row to go to and stays out of the tab order. The focused card wears a ring on its own edge instead of the browser's outline, and keeps it across a redraw, because the focus is handed to the card for the same host rather than dropped on the page. In a forced colour mode, where every card's edge is flattened to one system colour, the ring is a system `Highlight` outline held just off the card instead.

## Alerts

Set a webhook URL and netwatch POSTs a small JSON body whenever a host goes offline or comes back:

![The Alerts dialog: a write-only webhook, the quiet period and the SMTP settings for email](docs/netwatch-alerts.png)

The dialog lists each webhook by name without ever handing its URL back to the page.

```json
"alerts": {
  "webhook": "http://192.168.1.5:8080/netwatch",
  "webhooks": [{ "id": "chat", "name": "Ops chat", "url": "https://example.invalid/hook", "format": "slack" }],
  "quietMs": 60000,
  "repeatMs": 0,
  "downAfter": 2,
  "degradedMs": 900000
}
```

- An empty or missing `webhook` and no `webhooks` disables webhooks; email can still alert on its own. Only `http` and `https` URLs are accepted; anything else is reported at startup and ignored. `webhooks` is the list for more destinations: each entry has an `id` (letters, digits, `-` or `_`, not `default`), an optional `name` and a `url`, and the legacy single `webhook` plus the list may hold at most 5 targets together. Every target gets every alert, retries on its own and keeps its own delivery health; one failing target does not stop the others, and only the failed targets stay in the outbox.
- Each entry in `webhooks` may set `format`: `json` (the default), `slack`, `discord`, `ntfy` or `gotify`. JSON is the alert object described below. Slack gets `{ "text": "…" }`, Discord gets `{ "content": "…" }`, ntfy gets the message as a plain-text body with the title in a `Title` header (use its topic URL, such as `https://ntfy.sh/netwatch`), and Gotify gets `{ "title": "…", "message": "…", "priority": 5 }` (use its push URL, such as `https://gotify.example/message?token=…`). Slack and Discord carry the subject and the human text the email uses; ntfy and Gotify put the subject in the title. Long text is cut to what the service accepts (Discord 2000 characters, Slack 39000, ntfy 4000 bytes). The legacy `alerts.webhook` sends JSON, and `NETWATCH_WEBHOOK` sends JSON unless `NETWATCH_WEBHOOK_FORMAT` names another format.
- `quietMs` (default 60000) throttles each kind of alert per host, so a flapping host sends at most one `down` and one `up` per window — enough to know it is bouncing, without a message every poll.
- `repeatMs` (default 0) sends a reminder while a host stays down. Set it to a whole number of milliseconds from 60000 to 604800000 (one minute to one week); 0 turns reminders off. When the interval has passed since the last `down` page that covered the host, the next failed check queues another `down` message with `"repeat": true` (email subject "is still down"); the clock restarts from every page sent for it, including a grouped page. The wait is at least the quiet window plus the alert window, so a reminder is never swallowed as a duplicate. A reminder dropped by a mute or maintenance window is not reported, and the next failed check after the window tries again.
- `downAfter` (default 2) is how many checks in a row a host has to fail before a `down` message goes out. A host can carry its own `downAfter` (1 to 10) in `network.json` or through the **Down after** field in the host dialog; that count wins over `alerts.downAfter` for that host. The card says offline at the first one, because that is what the check saw, but a host that answers before the count is reached sends nothing at all — no outage and no recovery. `1` sends the first failure at once. A `down` message kept from going out — by a mute (even one set while the message waits in the alert window), the quiet window or no channel set — is not a reported outage, so no recovery follows.
- Alerts follow the diagram. When two or more monitored hosts below one node stop answering together and that node explains it — a switch or firewall with no check of its own whose every monitored host has failed, or one whose own check has failed too — you get one message for that node with the failing hosts in `affects` instead of one per host. A monitored parent that is down itself explains a single host behind it too: an AP and the one device behind it send one message naming the AP, not a second page for the device. A device behind a monitored parent that was reported down, or has not answered its own check yet, is held rather than paged on its own; a parent whose own page was muted or dropped does not hold the device's page. If the device is still down once the parent is back, its next failed check sends its own page. A grouped recovery names the parent only when the parent itself is back; a device that recovers first sends its own recovery. A single host under a switch with no check of its own is not an outage to group, so it is reported as itself. A parent without its own check is reported with `"inferred": true`, and its recovery message follows the same shape.
- `windowMs` (default: the poll interval, capped at 30 s; `0` sends immediately) is how long a transition waits for siblings to fail before grouping. Recovery messages use the same window.
- A host that stays slow is its own alert, because it is a problem nothing else reports: every check still succeeds, so no outage ever fires. `alerts.degradedMs` (default 900000 — 15 minutes) is how long a host has to be slower than its check's `slowMs` on **every** sample before one `degraded` message goes out, and one `recovered` message follows when it is normal again. The clock restarts on any sample inside the threshold, so a link bouncing across `slowMs` never accumulates its way into a page; a host that falls offline mid-stretch gets the down alert only, since the outage is the news. Raise `slowMs` on the check to stop classing it as slow at all.
- An `https` check whose certificate enters its warning window sends one `cert` message, and one `renewed` message when a later check finds the certificate outside the window again. The warning is not repeated on every check and survives a restart in the journal. A host that is muted when the certificate enters the window, or an install with no channel set, tries again on the next check instead of losing the warning; a failed check carries no certificate, so an outage is never read as a renewal.
- A host alerts when it is reported offline and again when it comes back. It also pages for a slow stretch, a certificate inside its warning window and an extra SNMP OID over its limit. Apart from those, a host that only dips into degraded stays quiet, and the first check after a start is never treated as a recovery.
- Alerts are live-mode only. Demo checks never send them, so a simulated outage cannot page anyone.
- A failed POST is retried twice with a short backoff (0.5 s, then 1.5 s), and then kept. The alert waits in a short outbox and is tried again after 30 s, 2 minutes, 5 minutes and 15 minutes, one alert at a time. Checks never wait on delivery, and a relay that restarts for a minute costs a delay instead of the page. The outbox is written to the journal, so a netwatch that restarts still owes what it owed. An alert nobody could take within an hour is dropped and the log says so; an email the server already accepted is never asked for again, because that would page twice for one outage. A queue that comes back while the process is in demo mode waits instead of arriving — the checks are not real, so nothing is delivered. `alerts.queued` in `/api/state` says how many are waiting and `alerts.queue` lists them (`id`, `host`, `event`, `firstAt`, `nextAt`, `channels`); `dropped` counts the ones the hour ran out on. `POST /api/alerts/queue` takes `{ "id", "action": "retry" }` to try one again at once, or `{ "id", "action": "drop" }` to remove it without sending; a drop does not add to `dropped`. The **Alerts** dialog lists the queue with **Retry** and **Drop** on each row.
- `POST /api/alerts/test` — the **Test alert** button on the dashboard — sends a `test` payload to every channel that is set and reports what each webhook and the mailbox answered, so you can confirm the setup without unplugging anything. It returns 400 when neither a webhook nor email is configured, and 502 when a channel refused it.
- A webhook that keeps failing does not fail silently. After the three attempts the last error and its time stay on record and a copy of the alert waits in the outbox; `GET /api/state` reports both under `alerts` (`enabled`, `queued`, `queue`, `oldestQueuedAt`, `dropped`, `lastDeliveredAt`, `lastError`, `lastErrorAt`, `failures`), with each target's own health under `alerts.webhooks` and the relay's own `lastDeliveredAt`, `lastError`, `lastErrorAt` and `failures` under `alerts.email`. With several webhooks the aggregate `lastError` names the target that failed. The dashboard shows a bar across the top saying nothing is being delivered, and the Alerts dialog lists each target with its last delivery or error. One successful delivery — a test alert counts — clears it. An install with no channel set at all says that in the same bar instead.
- If no check completes for five poll intervals or a minute, whichever is longer, netwatch alerts on itself: one `"event": "blind"` message per silent stretch, saying it is running but not watching. That is the failure a restart policy cannot see, because nothing exited. The clock starts at boot too, so a monitor that never finishes a first check raises the same alert instead of looking quiet.

The body a `json` webhook gets:

```json
{
  "event": "down",
  "id": "nas-01",
  "host": "nas-01",
  "address": "192.168.1.20",
  "status": "offline",
  "message": "nas-01 is not responding — connection refused",
  "error": "connection refused",
  "latency": null,
  "at": "2026-12-02T02:10:00.000Z"
}
```

The webhook targets can also be set from the dashboard: **Alerts**, next to **Test alert**, lists every target with the body format it uses and its last delivery or error, lets one be added by name, URL and format (`POST /api/webhooks`), its format changed without re-entering the URL (`PATCH /api/webhooks/<id>`), or removed (`DELETE /api/webhooks/<id>`), and saves `alerts.quietMs` and `alerts.repeatMs` (`POST /api/alerts`). The legacy `alerts.webhook` is the first target, named Webhook, and always uses `json`; **Turn off webhooks** clears it and the list. A URL is write-only — it is never sent back to the browser, because a webhook URL can carry a token. An env `NETWATCH_WEBHOOK` replaces the file's webhook targets with that one URL and refuses a webhook change rather than accepting one it would override; `NETWATCH_WEBHOOK_FORMAT` picks that target's format.

### External heartbeat

Netwatch can tell an outside service that it is still alive. That service alerts you when the requests stop, which covers the failure the `blind` alert cannot: the process or its host is gone, so nothing inside can send a message.

```json
"heartbeat": {
  "url": "https://hc-ping.com/…",
  "everyMs": 300000
}
```

- Netwatch sends the first `GET` only after it has finished one check, then one every `everyMs` milliseconds, from 30000 to 86400000; the default is 300000 (five minutes). A process that crashes before it watches any host therefore never pings the outside service. A config with no checked hosts finishes no check and sends nothing. A failed request is recorded and logged once per failing stretch. Nothing waits in the alert outbox and nothing is retried into a late ping: a delayed heartbeat would claim the monitor was alive during silence, and the outside service is the one that decides a missed ping is an alert.
- It runs in both demo and live mode, because it reports that the process is alive and checking, not that the hosts are up. The URL is write-only in the **Alerts** dialog, and `NETWATCH_HEARTBEAT` takes its place when set; the interval can still be changed in the dialog or the file.
- `GET /api/state` and the event stream carry `heartbeat` (`configured`, `locked`, `everyMs`, `lastSentAt`, `lastError`, `lastErrorAt`, `failures`); the URL is never in it. A failed heartbeat shows in the Alerts dialog and in the warning bar across the top.
- **Turn off heartbeat** clears the URL. A downloaded `network.json` leaves the heartbeat URL out, and an upload that names no heartbeat URL keeps the one in use; `heartbeat: null` or an empty `url` in an upload clears it. A config that others can read carries the heartbeat URL in the same warning as a webhook URL.

### Email

A mailbox is the second way out. The **Alerts** dialog writes the relay, its port, the TLS mode, the sender, the recipients and an optional user; the password only ever comes from `NETWATCH_SMTP_PASSWORD` in `/etc/default/netwatch`.

```json
"alerts": {
  "webhook": "",
  "quietMs": 60000,
  "email": {
    "host": "smtp.example.lan",
    "port": 587,
    "tls": "starttls",
    "from": "netwatch@example.lan",
    "to": ["ops@example.lan"],
    "user": "netwatch"
  }
}
```

- `tls` is `starttls` (the default, port 587), `implicit` (port 465) or `none` (port 25, accepted only for a relay on this host). A server that does not offer STARTTLS is an error rather than a reason to send a sign-in over a cleartext link, and authentication is only attempted the same way.
- `user`, when set, needs `NETWATCH_SMTP_PASSWORD`; `--check` fails a block with one and not the other. A `password` written into `network.json` is reported as a problem and never read, because every dashboard edit rewrites that file and every backup copies it.
- One message goes to every address in `to` (up to ten). A recipient the server refuses is named in the log without hiding the others.
- Email shares the webhook's `quietMs`: a flapping host sends one message per window, not one per channel per window. Beyond that the two are independent, so a webhook that is down does not stop the mail, and the dashboard's notice names whichever channel is failing.
- Delivery retries twice with the same backoff — but only while the message has not been handed over. Once the server has the body, a retry could deliver the same outage twice, so that failure is recorded instead and the outbox does not queue the message for another try.
- A test alert goes to every configured channel and reports each one, so it cannot say "sent" while the other way out is broken.
- The password is the one field the dialog does not have: it is read from `NETWATCH_SMTP_PASSWORD` in the settings file, which `install.sh` creates `0640`, and it is never written, returned or logged. A block that names a user and finds that empty is refused with a message rather than started unauthenticated.
- The address list is part of `/api/state` so the dialog can show what is set, which means anything that can reach the port can read it — the same as the host names and addresses the dashboard already publishes. The password is not in that state in any form.
- A relay with a certificate from a private CA is trusted through the system store or `NODE_EXTRA_CA_CERTS` in the settings file. A certificate that does not verify is an error, never a reason to carry on in the clear.
- The client is `node:net` and `node:tls` directly, so a default install still has nothing to install. There is no `ca` setting: a private CA belongs in the system store, where the rest of the host's TLS traffic already finds it.

`event` is `down` for an outage, `up` for the recovery from one, `degraded` for a host that has stayed slow or over an extra OID's limit past `alerts.degradedMs`, `recovered` for the end of that stretch, `cert` for a certificate inside its warning window, `renewed` for a renewal that takes it out again, and `test` for a test alert; `latency` is null when the check never got a reply. A reminder for a host that is still down is another `down` message with `"repeat": true`. Grouped alerts name the parent in `host`, list the hosts it covers in `affects`, and add `"inferred": true` when that parent has no check of its own.

## Muting alerts

Planned work should not page you. Alerts can be silenced without stopping the checks: the dashboard keeps updating and every transition is still written to the event log.

- **One host** — the `mute` button on a host row silences that host for 30 minutes. While muted the row shows `muted 28m` next to it, and clicking that again unmutes.
- **Everything** — pick a period in the top bar and press **Mute all**. A `muted · 42m left` chip appears in the header while it is on, and the button becomes **Unmute all**.
- A parent outage alert is silenced only when every host it covers is muted, so muting one host never hides a switch or firewall going down.
- Mutes are stored in the journal, so a restart does not quietly un-mute you, and they expire on their own — no timer to clean up.

### Maintenance windows

Planned work can be scheduled ahead of time instead of remembered at the moment it starts. **Maintenance** in the top bar opens the windows: a start time, an end time, an optional note, either all hosts or one or more monitored hosts, and an optional repeat — **Every day** or **Every week** — with an optional **Repeat until** time. While a window is active, a page is dropped when every host the page is about is covered by it — the same rule as mutes, so a window for one host never hides a parent outage that also covers others. Checks keep running and every transition still goes into the event log; when the window ends, the next failed check sends the page it owed. An active window shows as a `maintenance · … left` chip in the header, and the dialog lists active and upcoming windows with **Cancel** on each (`DELETE /api/maintenance/<id>`).

A repeating window keeps the length of its first window and starts again each day or week from the start time. The list shows the occurrence that is running or next, with the repeat beside its hosts, and **Cancel** removes the whole series. Without **Repeat until**, a repeat goes on until it is cancelled.

Windows live in `maintenance` in `network.json` — `id`, ISO `start` and `end`, optional `nodes` list (no list means every host), optional `note`, optional `repeat` (`"daily"` or `"weekly"`) and optional `until` — so a hand edit reloads like any other config and `--check` refuses an invalid window. `until` needs a repeat and no occurrence starts at or after it; the one that starts just before it still runs to its own end. A daily window must last less than 24 hours and a weekly one less than 7 days, so it cannot overlap its next occurrence. A repeat adds 24 hours or 7 days to the first start, so a window set in local time can start an hour earlier or later after a daylight-saving change. `POST /api/maintenance` schedules one and prunes windows that have already ended, including repeats past their last occurrence. A window can start in the past (one already running is allowed) and can last at most 30 days.

## Journal

Per-host uptime counters, the last status and latency, whether the outage behind that status was reported, and the event log are saved to `netwatch.journal.json` (next to the config, or wherever `JOURNAL` points) and restored on the next start.

- Writes are debounced to once every 5 s and go through a temp file plus rename, so an interrupted write cannot leave a half-written journal.
- The journal is flushed on `SIGINT`/`SIGTERM`; a `kill -9` can lose up to the last 5 s.
- The alert outbox and the per-host quiet windows are in the journal too, so a restart neither forgets an alert it still owes nor pages again for a host that already alerted inside its window. They are flushed immediately rather than on the debounce — waiting 5 s is exactly what a crash would punish.
- Latency and availability are also kept as rolling 5-minute buckets covering 24 hours. The `% 24h` figure on each host row is computed from them, and the sparkline is drawn from them until fresh samples fill the in-memory window after a restart.
- The same checks and latency are also kept in hourly buckets for 30 days; the `% 7d` and `% 30d` figures on each host row come from them, the **history** action shows those hours for one host and outlines an hour in blue when its average latency was over the check's `slowMs`, and the buckets survive a restart along with the day. A journal written before hourly buckets existed starts the week with the day it already holds, and one written before hourly buckets stored latency keeps its counts with no average to show.
- The recent sparkline samples themselves are in memory only, so a restart briefly shows the coarser bucket view instead of nothing.
- An unreadable journal is reported on stderr and ignored, and the server starts with a clean slate. Delete the file for the same effect.
- The same numbers are available without the UI: `GET /api/history` returns every host's recent samples, the newest 40 of its 5-minute buckets, its stored `hourly` buckets as `[start, checks, fails, latencyMs]`, its `slowMs` threshold, and `uptime7` and `uptime30` from them — the 24-hour figures are computed from all 288 of the 5-minute ones. `GET /api/history?host=nas-01` returns one host by id or name, and 404 for a host it does not have. The journal itself is plain JSON — copy `netwatch.journal.json` to keep the raw buckets longer than 30 days.
- `GET /metrics` serves the same numbers as Prometheus text: `netwatch_up`, `netwatch_latency_ms`, `netwatch_uptime_ratio`, `netwatch_uptime_24h_ratio`, `netwatch_uptime_7d_ratio`, `netwatch_uptime_30d_ratio`, `netwatch_tls_expiry_days` for hosts that reported a certificate, `netwatch_last_check_timestamp_seconds` and `netwatch_build_info`. The delivery side travels with them — `netwatch_alerts_queued`, `netwatch_alerts_dropped_total`, `netwatch_alerts_last_delivery_timestamp_seconds` and `netwatch_journal_last_saved_timestamp_seconds` — because every check answering while the alerts pile up or the journal stops reaching the disk is the one failure a scrape would otherwise call healthy. It reads like the rest of the API, so an existing Prometheus scrapes it with no exporter and no token.
- A write that fails — a full disk, a `/data` volume that did not mount — is kept rather than only printed: `/api/state` reports `journal.lastError`, `journal.lastSavedAt` and `journal.lastErrorAt`, and the dashboard says the history is only in memory until it is fixed. The checks keep running either way, which is exactly why the disk going quiet needs to be visible.

The file is ignored by git.

## Config history

Every save from the dashboard — a host added, a check edited, the webhook set, the mode switched — keeps the file it replaced in `netwatch-history/` beside the config. **History** in the top bar lists the last ten, newest first, each with the title, node count and mode it would bring back, and **Restore** puts one back.

![The History dialog: each earlier version with the title, node count and mode it would bring back](docs/netwatch-history.png)

- Listing is `GET /api/config/history`; restoring is `POST /api/config/restore` with `{"name": "2026-12-03T21-30-00-123Z-000.json"}`. The name has to be one this process wrote, so a path is not a config version.
- A version goes through the same checks `--check` runs before it replaces anything, so a copy naming a mail relay this process has no password for is refused with the reason rather than adopted.
- The file that comes back is adopted the way a reload adopts one: the diagram, the loop, the title, the mode and the alert settings all follow it, without a restart.
- The file being replaced is kept first, so a restore is undone by restoring the entry it created.
- Copies hold whatever the config holds — a webhook URL, a heartbeat URL, an SNMP community — so they are written `0600` in a `0700` directory. Back up `network.json` and `netwatch-history/` together, or neither.
- Ten is the cap, oldest dropped first. Hand edits are not saves: `kill -HUP` and **Reload config** adopt a file without keeping a copy of what they replaced.
- **Download network.json** saves the current config as a file; webhook URLs and the heartbeat URL are left out of it because they can carry tokens. **Upload network.json** reads a file from disk, runs the same checks as `--check`, keeps the current file in the history and adopts the new one live (`POST /api/config/import`). The upload replaces the whole config, except that a file with neither `alerts.webhook` nor `alerts.webhooks` keeps the webhooks in use, and a file with no heartbeat URL keeps the heartbeat in use, so a download and upload round trip does not stop alerting or the heartbeat. A file that sets either webhook field, even to `""` or `[]`, replaces them like any other setting; `heartbeat: null` or an empty `heartbeat.url` turns the heartbeat off. `keptWebhooks` and `keptHeartbeat` in the answer say what was kept.

The directory is ignored by git.

## Tests

```bash
npm test
```

`node:test` runs every `*.test.js` under `tests/`, so there is nothing to install and a new suite needs no registration. `tests/install.test.sh` is a shell harness and has a CI job of its own:

- `tests/api.test.js` drives a real server over HTTP. Every test starts its own server against a scratch config and journal in a temp directory, on a port it picks at runtime, so `network.json` is never read by the server under test nor written by the suite. The same suite covers the version and alert-status fields on `/api/state`, the alert queue and its retry and drop controls, `/api/history`, `/metrics`, the `openToLan` flag, the token gate on reads and changes with its read cookie and the read-only token, multiple webhooks and their formats, the env webhook format override, repeat intervals, maintenance windows and their repeats, config download and import, webhooks and the heartbeat kept across a download and upload round trip, the external heartbeat with its env override, `--version`, that an edit keeps the mode `network.json` already had, and that SIGHUP adopts a hand-edited config while a file that fails the checks leaves the running one in place.
- `tests/dashboard.test.js` reads `public/app.js` and `public/index.html` without a browser: the script has to compile, every element id it looks up has to exist in the page, and every `dataset` key it reads has to be one it also writes. It reads the page as text; the suite below is what loads it.
- `tests/browser.test.js` loads the dashboard in Chromium against a server it starts itself on a demo config: the diagram has to be drawn with every node's name in it, the monitored hosts have to be listed, a state frame this test opens for itself has to arrive over the stream, the header clock has to move off the em dash, a host added through the dialog has to be drawn, listed and written to `network.json`, a muted host has to say so, a host's 30-day history dialog has to show its figures and 720 hourly cells, slow hours have to be marked with their latency, worst-first sorting has to reorder the host list, restoring the version a save kept has to put the previous topology back, and nothing may reach the console as an error or as an uncaught exception. It is the only check that runs the page, because a script that compiles and then throws on its first frame passes every other one. Playwright is not a dependency — the app installs nothing to run — and the suite runs only when asked, because a machine with Playwright but without Chromium's system libraries should not fail `npm test` for a browser it never needed: install both (`npm i --no-save playwright && npx playwright install chromium`) and run it with `NETWATCH_BROWSER=required node --test tests/browser.test.js`. CI is the one place that asks, and there a missing install is a failure rather than a skip. Chromium's own sandbox is tried first and its failure fails the check, so a broken sandbox is a failure to fix, not one to run past; a container that cannot sandbox at all opts into falling back to `--no-sandbox` with `NETWATCH_BROWSER_SANDBOX=fallback`.
- `tests/harness.test.js` drives the shared browser launch through a fake Playwright, because the branch it covers runs only in a container that cannot sandbox and no CI job is one: a refused sandbox fails the check and is not retried; with `NETWATCH_BROWSER_SANDBOX=fallback` that one refusal is retried exactly once with `--no-sandbox`, logging why the sandbox was dropped, and a retry that also fails throws rather than launching again.
- `tests/journal.test.js` proves a save is coalesced: two saves inside the delay leave the file untouched until `flush()` writes the newest — which is what a shutdown and an upgrade rely on.
- `tests/alerts.test.js` covers delivery against a local webhook and a fake relay, including the outbox: an alert the webhook kept refusing is queued, a second `Alerts` restored from the first one's state sends it, a quiet window survives the same round trip, only the channel that failed stays queued, an alert older than the hour is dropped rather than sent, and a queued alert can be retried at once or dropped by id. A `Monitor` started on the journal another `Monitor` wrote comes back with the same queue and the same quiet window. It also drives a slow host through `Monitor.apply` — a good sample resets the stretch, a stretch longer than `degradedMs` sends one `degraded` message with the latency in it, another slow sample sends nothing, and a normal one sends `recovered`. A certificate inside its warning window sends one `cert` message, a failed check is not read as a renewal, and a renewal sends `renewed`; a mute does not lose the warning, and a restart remembers one already reported. A host that fails one check and answers before the count in `downAfter` sends nothing at all, a host's own `downAfter` overrides the file default, a page kept from going out by a mute (even one set while it waits in the alert window) or no channel set is not reported, so no recovery follows, and a restart keeps what was already reported about an offline host. An AP that goes down with a device behind it sends one page, the device does not page on its own while the AP is down, nor answer a held page with a recovery, a muted AP does not hold the device's page, and a staggered recovery never names the AP while the AP is still offline. It also covers reminders while a host stays down, pages dropped inside an active or repeating maintenance window, its next occurrence and its `until`, sending to several webhooks with only the failing target queued, the body each format sends (JSON, Slack, Discord, ntfy and Gotify), a long alert cut to what Discord and ntfy accept, an unknown format refused while the working target stays, and the per-target delivery health.
- `tests/sse.test.js` drives the stream through a fake socket: a full socket skips frames and is written only the newest snapshot when it drains, so one stalled tab cannot queue the whole history.
- `tests/support.test.js` reads the CI matrix, `engines`, this README and the Dockerfile base and fails when they disagree about which Node lines are supported.
- `tests/ci.test.js` holds the two suites above to the workflow that runs them: the browser job has to install Playwright and invoke the suite with `NETWATCH_BROWSER=required`, the systemd job has to run the script, the script has to verify the unit, save something and look at the journal, and both have to be named here. It also fails if `playwright` ever becomes a dependency, which would be the end of the one claim netwatch makes about installing nothing.
- `tests/docs.test.js` reads the IHDR of every PNG in `docs/` without needing a decoder: the figures have to be the reviewed set, at 2x — a floor on each one's width, which a `deviceScaleFactor 1` re-shoot halves — quantized to an 8-bit palette rather than truecolour, and under a byte ceiling of their own as well as 512 KB together. Heights are left free, because they follow how much content a figure happens to show; the per-figure ceiling is what stops one shot from going back to truecolour and hiding inside the directory total. It exists because all of it drifted: four figures were re-shot at 1x while the editor shot stayed 2x, and re-shooting all five at 2x in truecolour put `docs/` at 1.5 MB until a 256-colour palette brought it to 239 KB. The two dashboard figures are re-shot by `tests/screenshots.js`, which the browser job runs on every push and uploads as an artifact: a screenshot of the page needs a browser, that job is where one runs, and a layout change no longer leaves the README showing the old drawing. It starts Chromium through the same helper as the suite, so a container that cannot run the sandbox shoots them with `NETWATCH_BROWSER_SANDBOX=fallback node tests/screenshots.js`.
- `tests/release.test.js` holds the release path to the README: the image name the publish step builds from `GITHUB_REPOSITORY` has to be the one the Docker section pulls, that pull has to carry the version `package.json` ships, every other `ghcr.io` path the section names has to be that image or a path under it, and a tag has to build once with the checks running on the image it published rather than a second build. It also holds both halves of "published" in place: the `latest` pointer is moved only after `releases/latest` and the tag's own release are read, so a job re-run for an older tag cannot drag it back, and it is then compared with the tag's own manifests rather than merely asked to answer; the tag's release entry is checked against `releases/latest`, after the image and the pointer. It exists because these drifted: `1.1.6` went out one path deeper than the README pulled, and an anonymous pull of a name that is not there answers 401 exactly like a private package.
- `tests/rollup.test.js` is the grouping rules on their own over an in-memory tree: which failing hosts collapse into one outage and under which ancestor, that a partly failed switch explains nothing, that one host under a switch is never a group, and that a monitored node explains its children only when it is offline itself.
- `tests/install.test.sh` — `sudo bash tests/install.test.sh` — runs `install.sh` itself in a throwaway root: a fake `/etc`, scratch `/opt` and `/srv`, and a `systemctl` stub that starts the server from the unit that was just installed. The unit rendered from a non-default `APP_DIR`, user, group and port, the user and group it creates, the config an upgrade keeps, the port the readiness probe waits on, the mode of the settings file and of the config, the version file, the warning about a readable config, the upgrade/downgrade line, `--uninstall`, the sandbox directives in the unit and the directories it renders writable for a moved config and journal, a ping check run with only `CAP_NET_RAW` available — the arrangement `AmbientCapabilities=` makes — and the warning an install under `/home` gets — including an account that was not the one `install.sh` created being left in place — are all asserted; run as root it also checks the resulting ownership on disk. It counts the checks it ran, so a run that stopped early cannot pass as one that tested everything. It has its own CI job, because it needs root and mounts its own `/etc` and network namespace.
- `tests/systemd.test.sh` — `sudo bash tests/systemd.test.sh` — boots real systemd in a privileged container built from `tests/systemd.Dockerfile`, runs `install.sh` inside it, and then asserts what the sandbox does rather than what the unit says: `systemd-analyze verify` accepts the installed unit, `systemctl show` reports the `ProtectSystem`, `ProtectHome` and `NoNewPrivileges` values that were loaded, `systemctl reload` adopts an edited config into the process that was already running — the one line of the unit nothing else executes — the process systemd started has `CAP_NET_RAW` and nothing else in its bounding set, the service's own mount namespace refuses a write in `/etc` and allows one in `/opt/netwatch`, a save from the dashboard writes `network.json` 0640 and keeps the file it replaced at 0700/0600, the journal reaches the disk, and a live ping at loopback answers — the arrangement `CAP_NET_RAW` exists for, which demo mode never exercises and the install harness can only simulate with `setpriv`. It counts the checks it ran, so a run that stopped early cannot pass as one that tested everything, and it needs root and a Docker that can start a privileged container; the checkout is mounted read-only, since `install.sh` only reads from it.
- `tests/heartbeat.test.js` drives the external heartbeat against a local receiver: one GET to the configured URL, a 500 recorded and cleared by a later 200, the immediate first ping and a URL change, shutoff after **Turn off heartbeat**, the env URL override with an editable interval, bad URL and interval values refused while the working heartbeat stays, and a refused connection reported instead of thrown.
- `tests/smtp.test.js` runs the email client against `tests/fake-smtp.js`, a fake relay that speaks the parts of SMTP the client uses: the message's headers and CRLF endings, dot-stuffing, AUTH PLAIN and AUTH LOGIN, a refused recipient that does not hide the others, a server without STARTTLS, a rejected sign-in, and the one failure that must not be retried — a body the server already has. It also completes a real STARTTLS handshake and a real implicit-TLS handshake against `tests/fixtures/smtp-cert.pem`, a self-signed certificate for 127.0.0.1 made for this suite and nothing else, and proves an untrusted certificate stops the send before `MAIL FROM` instead of falling back to cleartext. It also checks the settings validation: the environment-only password, a cleartext relay allowed on this host only, and the address and port rules. All of it is loopback.
- `tests/checks.test.js` tests the checkers themselves, which the API suite never reaches because it runs in demo mode: a throwaway TCP listener and a local HTTP server for connect, refusal and status codes, a fake `ping` script on `PATH` for reply parsing and the usual failure messages, a fake SNMP agent on UDP for the metrics, error status, objectless and malformed replies, plus the timeout, the retry-once-before-offline rule and the slow threshold, a fake nameserver on loopback for the `dns` check, the certificate-expiry maths, the body cap refusing to vouch for a body it cut off, and the monitor itself: a journal it cannot read is named, a new interval is adopted without dropping a host's counters, hourly buckets are kept for 30 days with their average latency, the weekly and 30-day figures come from them, the hourly list is exposed for the host view, older journals are upgraded from their day or keep counts without latency, at most 32 checks run at once, and the first heartbeat waits for a check to finish. All of it is loopback, so it needs no network access and no privileges.
