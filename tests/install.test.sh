#!/usr/bin/env bash
#
# Drives install.sh in a throwaway root, so the things `npm test` cannot reach — the user and
# group it creates, the unit it renders from the overrides, the config it keeps on an upgrade
# and the port its readiness probe waits on — are asserted instead of assumed.
#
#   bash tests/install.test.sh
#
# It re-execs itself under user namespaces: a fake /etc (so groupadd and useradd have somewhere
# to write), scratch /opt and /srv trees, and its own network namespace, so nothing on the host
# is touched and the ports it binds cannot collide with a real service. That needs root or
# unprivileged user namespaces plus unshare, mount and ip; CI runs it under sudo.
#
# Two stubs stand in for what a namespace cannot provide. systemctl starts the server from the
# unit install.sh just installed, using that unit's WorkingDirectory, EnvironmentFile and PORT.
# install drops -o/-g only when this runs as a mapped root, because chown to an id the namespace
# has not mapped fails with EINVAL; as real root it runs the real install and ownership is
# asserted on disk.

set -uo pipefail

if [ "${NETWATCH_IN_NS:-}" != 1 ]; then
  for tool in unshare mount ip; do
    command -v "$tool" > /dev/null 2>&1 || {
      printf 'install test: %s is needed to build a throwaway root\n' "$tool" >&2
      exit 2
    }
  done
  NODE=${NODE:-$(command -v node || true)}
  [ -n "$NODE" ] || { printf 'install test: no node on PATH\n' >&2; exit 2; }
  # -r maps this user to root, which is what makes the fake /etc writable without sudo. As real
  # root it would map 0 to itself and leave everything owned by another user (the checkout, a
  # node installed under someone's home) unreachable, so it is only used when it is needed.
  # Ownership is the other difference: only a real root can chown to the users this creates.
  if [ "$(id -u)" -eq 0 ]; then
    drops_ownership=0
    namespace=(-m -n)
  else
    drops_ownership=1
    namespace=(-r -m -n)
  fi
  export NETWATCH_IN_NS=1 H=${H:-/tmp/netwatch-install-harness} NODE
  export DROPS_OWNERSHIP=$drops_ownership
  exec unshare "${namespace[@]}" --fork bash "$0" "$@"
fi

REPO=${REPO:-$(cd -- "$(dirname -- "$0")/.." && pwd)}
NODE=${NODE:?NODE was not carried into the namespace}
VERSION=$("$NODE" -e 'process.stdout.write(require(process.argv[1]).version)' "$REPO/package.json")
export NODE_BIN=$NODE
export STUB=$H/stub

PASS=0
FAIL=0
# A run that stops early has still printed nothing wrong, so the checks themselves are counted. A
# full run makes 147 of them, or 151 as root, where the four ownership checks also run; anything
# under this floor means whole sections never ran.
MIN_CHECKS=134
ok() { PASS=$((PASS + 1)); printf 'PASS %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n' "$*"; }
is() { if [ "$2" = "$3" ]; then ok "$1 = $3"; else bad "$1: expected [$3] got [$2]"; fi; }
# What an assertion was looking at, printed only when it fails: the text a command printed is
# usually a line that says something slightly different, and the alternative is re-running the
# whole job to find out.
show() { printf '%s\n' "$1" | sed 's/^/    | /' >&2; }
# Matched in the shell rather than by piping the text into grep. Two assertions on one string once
# disagreed in CI — one found its text, the next did not — and a subprocess is the only thing that
# could have read the same bytes differently: a reader that exits early fails its writer under this
# script's pipefail (141, as with head), which is what grep -q does on its first match, so the
# pipeline can report failure for text it printed. Nothing here forks, so the verdict is the text.
has() { if [[ $2 == *"$3"* ]]; then ok "$1"; else bad "$1 (missing: $3)"; show "$2"; fi; }
hasnt() { if [[ $2 == *"$3"* ]]; then bad "$1 (present: $3)"; show "$2"; else ok "$1"; fi; }
line() { if grep -qx -- "$2" "$1"; then ok "$(basename "$1"): $2"; else bad "missing line [$2] in $1"; fi; }

# ---------------------------------------------------------------- throwaway root and PATHs

rm -rf "$H"
mkdir -p "$H/etc/systemd/system" "$H/etc/default" "$H/opt" "$H/srv" "$STUB" "$H/stub-bin" "$H/bin-ping" "$H/bin-noping"

printf 'root:x:0:0:root:/root:/bin/bash\n' > "$H/etc/passwd"
printf 'root:x:0:\n' > "$H/etc/group"
: > "$H/etc/shadow"
: > "$H/etc/gshadow"
: > "$H/etc/.pwd.lock"
printf 'passwd: files\ngroup: files\nshadow: files\n' > "$H/etc/nsswitch.conf"
cat > "$H/etc/login.defs" <<'EOF'
SYS_UID_MIN 100
SYS_UID_MAX 999
SYS_GID_MIN 100
SYS_GID_MAX 999
UID_MIN 1000
UID_MAX 60000
GID_MIN 1000
GID_MAX 60000
EOF
cat > "$H/etc/default/useradd" <<'EOF'
GROUP=100
HOME=/home
SHELL=/bin/sh
SKEL=/etc/skel
CREATE_MAIL_SPOOL=no
EOF
# Without this, /usr/bin/awk and friends are dangling symlinks once /etc is rebound.
cp -a /etc/alternatives "$H/etc/alternatives" 2>/dev/null || true

cat > "$H/stub-bin/install" <<'EOF'
#!/usr/bin/env bash
# The arguments are logged first, so what install.sh asked for is assertable either way.
mkdir -p "$STUB"
printf 'install %s\n' "$*" >> "$STUB/install-args.log"
# As real root the ownership flags are applied for real and checked on disk. Under a mapped
# root the target ids are not in the mapping and chown fails with EINVAL, so they are dropped.
[ "${DROPS_OWNERSHIP:-0}" = 1 ] || exec /usr/bin/install "$@"
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o | -g) shift 2 ;;
    -o* | -g*) shift ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/install "${args[@]}"
EOF

cat > "$H/stub-bin/systemctl" <<'EOF'
#!/usr/bin/env bash
unit=/etc/systemd/system/netwatch.service
mkdir -p "$STUB"
stop() { [ -f "$STUB/pid" ] && kill "$(cat "$STUB/pid")" 2>/dev/null; rm -f "$STUB/pid"; }
case "${1:-}" in
  restart | start)
    stop
    # Everything the server needs comes from the unit — the settings file it reads included —
    # so a unit that disagrees with the install shows up as a service that never answers.
    port=$(sed -n 's/^Environment=.*PORT=\([0-9][0-9]*\).*$/\1/p' "$unit")
    dir=$(sed -n 's/^WorkingDirectory=//p' "$unit")
    envfile=$(sed -n 's/^EnvironmentFile=-*//p' "$unit")
    printf '%s\n' "$port" > "$STUB/port"
    printf 'restart\n' >> "$STUB/restarts"
    : > "$STUB/env"
    if [ -n "$envfile" ] && [ -f "$envfile" ]; then
      grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$envfile" >> "$STUB/env" || true
      set -a
      . "$envfile" 2>/dev/null || true
      set +a
    fi
    ( cd "$dir" && exec env PORT="$port" "$NODE_BIN" server.js ) > "$STUB/server.out" 2>&1 &
    echo $! > "$STUB/pid"
    sleep 0.5
    exit 0
    ;;
  is-active)
    [ -f "$STUB/pid" ] && kill -0 "$(cat "$STUB/pid")" 2>/dev/null && exit 0
    exit 3
    ;;
  status) echo "stub systemctl: $(wc -l < "$STUB/restarts" 2>/dev/null || echo 0) starts"; exit 0 ;;
esac
exit 0
EOF

cat > "$H/stub-bin/journalctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF

chmod +x "$H/stub-bin/install" "$H/stub-bin/systemctl" "$H/stub-bin/journalctl"
for dir in "$H/bin-ping" "$H/bin-noping"; do
  for stub in install systemctl journalctl; do ln -s "$H/stub-bin/$stub" "$dir/$stub"; done
done
for dir in "$H/bin-ping" "$H/bin-noping"; do
  for f in /usr/bin/* /usr/sbin/* /usr/local/bin/*; do
    base=${f##*/}
    [ "$base" = ping ] && continue
    [ -e "$dir/$base" ] && continue
    ln -s "$f" "$dir/$base"
  done
done
# The only difference between the two PATHs is whether a ping answers `command -v`; install.sh
# warns on presence alone, and demo mode never runs one, so a stub is enough where the image
# has no iputils-ping.
if ping_bin=$(command -v ping 2>/dev/null); then
  ln -s "$ping_bin" "$H/bin-ping/ping"
else
  printf '#!/bin/sh\nexit 0\n' > "$H/bin-ping/ping"
  chmod +x "$H/bin-ping/ping"
fi

# The default APP_DIR lives under /opt, so the scratch tree is bound over /opt — which would
# hide a node installed there (CI keeps it in /opt/hostedtoolcache). Keep a copy outside it.
case "$NODE" in
  /opt/*)
    cp -- "$NODE" "$H/node"
    NODE=$H/node
    export NODE NODE_BIN=$NODE
    ;;
esac

mount -t tmpfs tmpfs /run
mkdir -p /run/systemd/system
mount --bind "$H/etc" /etc
mount --bind "$H/opt" /opt
mount --bind "$H/srv" /srv
ip link set lo up

UNIT=/etc/systemd/system/netwatch.service
reset_stub() { stop_server; rm -rf "$STUB"; mkdir -p "$STUB"; }
# Stub scripts live outside $STUB: reset_stub() wipes the state directory between scenarios.
stop_server() {
  if [ -f "$STUB/pid" ]; then kill "$(cat "$STUB/pid")" 2>/dev/null; sleep 0.3; fi
  rm -f "$STUB/pid"
}
trap 'stop_server' EXIT

# ---------------------------------------------------------------- A: defaults, no ping

reset_stub
rm -rf /opt/netwatch /srv/netwatch-alt "$UNIT" /etc/default/netwatch
out=$(PATH="$H/bin-noping" bash "$REPO/install.sh" 2>&1)
rc=$?
is "A fresh install with defaults exits" "$rc" 0
[ -f /opt/netwatch/server.js ] && ok "A app copied to /opt/netwatch" || bad "A app not in /opt/netwatch"
if diff -q "$REPO/netwatch.service" "$UNIT" > /dev/null; then
  ok "A default overrides leave the unit byte-for-byte as shipped"
else
  bad "A the unit changed under default overrides"
  diff -u "$REPO/netwatch.service" "$UNIT"
fi
has "A warns that a ping check failed" "$out" "failed when probed live"
has "A names the host whose ping check failed" "$out" "gateway"
is "A started on the default port" "$(cat "$STUB/port")" 3000
line "$UNIT" "EnvironmentFile=-/etc/default/netwatch"
[ -f /etc/default/netwatch ] && ok "A created the service settings file" || bad "A did not create /etc/default/netwatch"
is "A creates it 0640" "$(stat -c %a /etc/default/netwatch)" 640
has "A asks for root and the service group on it" "$(cat "$STUB/install-args.log")" "-m 0640 -o root -g netwatch"
if [ "$DROPS_OWNERSHIP" = 0 ]; then
  is "A gives the settings file to root" "$(stat -c %U /etc/default/netwatch)" root
  is "A gives the settings file to the service group" "$(stat -c %G /etc/default/netwatch)" netwatch
  is "A gives the app directory to the service user" "$(stat -c %U /opt/netwatch)" netwatch
  is "A gives the app files to the service user" "$(stat -c %U /opt/netwatch/server.js)" netwatch
else
  printf 'SKIP ownership on disk: not root, so the install stub dropped -o/-g\n'
fi
has "A reports the new settings file" "$out" "created /etc/default/netwatch"
has "A prints the version the service reports" "$out" "version  $VERSION"
is "A installs the config private" "$(stat -c %a /opt/netwatch/network.json)" 640
is "A records the version it installed" "$(cat /opt/netwatch/VERSION)" "$VERSION"
hasnt "A stays quiet about its own private config" "$out" "can be read by others"

# ---------------------------------------------------------------- B: every override set

reset_stub
rm -rf /opt/netwatch /srv/netwatch-alt "$UNIT"
out=$(PATH="$H/bin-noping" APP_DIR=/srv/netwatch-alt SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8081 \
  bash "$REPO/install.sh" 2>&1)
rc=$?
is "B install with a custom directory, user and port exits" "$rc" 0
[ -f /srv/netwatch-alt/server.js ] && ok "B app copied to /srv/netwatch-alt" || bad "B app not in /srv/netwatch-alt"
[ -e /opt/netwatch ] && bad "B wrote /opt/netwatch anyway" || ok "B left /opt/netwatch alone"
line "$UNIT" "WorkingDirectory=/srv/netwatch-alt"
line "$UNIT" "ReadWritePaths=/srv/netwatch-alt"
line "$UNIT" "User=monitor"
line "$UNIT" "Group=monitor"
line "$UNIT" "Environment=HOST=0.0.0.0 PORT=8081"
has "B server started on the port the unit sets" "$(cat "$STUB/port")" "8081"
has "B waits for the unit's port, not 3000" "$out" "serving on http://127.0.0.1:8081"
hasnt "B did not fall through to the failure path" "$out" "did not answer on port"
has "B warns about ping with a custom directory too" "$out" "gateway"
has "B reports the config in the custom directory" "$out" "/srv/netwatch-alt/network.json"

# ---------------------------------------------------------------- C: re-run keeps the config

"$NODE" -e '
  const file = process.argv[1];
  const config = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  config.title = "MARKER-KEPT";
  require("node:fs").writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
' /srv/netwatch-alt/network.json

printf 'NETWATCH_SNMP_COMMUNITY=marker\n' >> /etc/default/netwatch
out=$(PATH="$H/bin-ping" APP_DIR=/srv/netwatch-alt SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8081 \
  bash "$REPO/install.sh" 2>&1)
rc=$?
is "C re-run exits" "$rc" 0
has "C keeps the operator's network.json" "$(cat /srv/netwatch-alt/network.json)" "MARKER-KEPT"
has "C warns when the ping probe still fails" "$out" "failed when probed live"
has "C says the settings file is kept" "$out" "keeping the existing /etc/default/netwatch"
has "C keeps the operator's settings file" "$(cat /etc/default/netwatch)" "NETWATCH_SNMP_COMMUNITY=marker"
has "C starts the service with those settings" "$(cat "$STUB/env")" "NETWATCH_SNMP_COMMUNITY=marker"
has "C says the group already exists" "$out" "group monitor already exists"
has "C says the user already exists" "$out" "user monitor already exists"
is "C restarted the service once per install" "$(grep -c restart "$STUB/restarts")" 2
line "$UNIT" "WorkingDirectory=/srv/netwatch-alt"
line "$UNIT" "User=monitor"

# ---------------------------------------------------------------- D: no ping checks, no ping

copy=$H/repo-copy
rm -rf "$copy"
cp -a "$REPO" "$copy"
"$NODE" -e '
  const file = process.argv[1];
  const config = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  config.nodes = config.nodes.filter((node) => !node.check || node.check.type !== "ping");
  require("node:fs").writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
' "$copy/network.json"

reset_stub
rm -rf /srv/nw-fresh "$UNIT"
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-fresh SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8082 \
  bash "$copy/install.sh" 2>&1)
rc=$?
is "D install from a config with no ping checks exits" "$rc" 0
hasnt "D stays quiet about ping when nothing needs it" "$out" "no ping on PATH"
has "D installs on the requested port" "$out" "serving on http://127.0.0.1:8082"

# ---------------------------------------------------------------- E: upgrade warns on the file it runs

reset_stub
out=$(PATH="$H/bin-noping" APP_DIR=/srv/netwatch-alt SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8081 \
  bash "$copy/install.sh" 2>&1)
rc=$?
is "E upgrade exits" "$rc" 0
has "E warns about the installed config, not the checkout's" "$out" "gateway"

# ---------------------------------------------------------------- F: a ping check that answers

# The warning has to be about the probe's result, not about ping being installed: this copy
# points its ping check at loopback, so the same real ping that failed above now passes.
copy_ok=$H/repo-ping-ok
rm -rf "$copy_ok"
cp -a "$REPO" "$copy_ok"
"$NODE" -e '
  const file = process.argv[1];
  const config = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  for (const node of config.nodes) {
    if (node.check && node.check.type === "ping") node.check.host = "127.0.0.1";
  }
  require("node:fs").writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
' "$copy_ok/network.json"

reset_stub
rm -rf /srv/nw-ping-ok "$UNIT" /etc/default/netwatch
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-ping-ok SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8083 \
  bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "F install with a ping check that answers exits" "$rc" 0
hasnt "F stays quiet when the ping probe passes" "$out" "failed when probed live"
has "F still reports the new settings file" "$out" "created /etc/default/netwatch"
line "$UNIT" "EnvironmentFile=-/etc/default/netwatch"

# ---------------------------------------------------------------- G: a settings file of one's own

reset_stub
rm -rf /srv/nw-env /etc/netwatch "$UNIT"
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-env SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8084 \
  ENV_FILE=/etc/netwatch/service.env bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "G install with a custom settings file exits" "$rc" 0
line "$UNIT" "EnvironmentFile=-/etc/netwatch/service.env"
[ -f /etc/netwatch/service.env ] && ok "G created it at the path it was given" || bad "G did not create /etc/netwatch/service.env"

printf 'NETWATCH_WEBHOOK=https://example.invalid/marker\n' >> /etc/netwatch/service.env
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-env SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8084 \
  ENV_FILE=/etc/netwatch/service.env bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "G re-run with that file exits" "$rc" 0
has "G keeps the operator's settings" "$(cat /etc/netwatch/service.env)" "example.invalid/marker"
has "G starts the service with them" "$(cat "$STUB/env")" "NETWATCH_WEBHOOK=https://example.invalid/marker"

printf 'PORT=9999\n' >> /etc/netwatch/service.env
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-env SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8084 \
  ENV_FILE=/etc/netwatch/service.env bash "$copy_ok/install.sh" 2>&1)
has "G warns that the unit overrides PORT in that file" "$out" "sets HOST or PORT"
# The advice has to be a form sudo keeps: an assignment before sudo goes into sudo's own
# environment, which env_reset drops, so the port would silently stay 3000.
has "G suggests a form sudo keeps" "$out" "sudo PORT=8081 ./install.sh"

# ---------------------------------------------------------------- H: an existing settings file

# The file used to be created world-readable, so an upgrade has to close it — without touching
# one the operator has already made stricter than 0640.
reset_stub
rm -rf /srv/nw-tight "$UNIT" /etc/netwatch-tight
printf 'NETWATCH_WEBHOOK=https://example.invalid/token\n' > /etc/netwatch-tight
chmod 0644 /etc/netwatch-tight
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-tight SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8085 \
  ENV_FILE=/etc/netwatch-tight bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "H install over an existing settings file exits" "$rc" 0
is "H tightens a world-readable settings file" "$(stat -c %a /etc/netwatch-tight)" 640
has "H says what it tightened it to" "$out" "tightened /etc/netwatch-tight to 0640"
has "H leaves the operator's settings alone" "$(cat /etc/netwatch-tight)" "example.invalid/token"

chmod 0600 /etc/netwatch-tight
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-tight SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8085 \
  ENV_FILE=/etc/netwatch-tight bash "$copy_ok/install.sh" 2>&1)
is "H leaves a stricter file at" "$(stat -c %a /etc/netwatch-tight)" 600
hasnt "H does not claim to have tightened that one" "$out" "tightened /etc/netwatch-tight"

# ---------------------------------------------------------------- J: a config others can read

# network.json can carry a webhook token and SNMP communities, so a host installed before that
# mattered has it called out instead of quietly upgraded.
reset_stub
rm -rf /srv/nw-readable "$UNIT"
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-readable SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8086 \
  bash "$copy_ok/install.sh" 2>&1)
is "J install exits" "$?" 0
hasnt "J says nothing about a fresh private config" "$out" "can be read by others"

chmod 0644 /srv/nw-readable/network.json
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-readable SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8086 \
  bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "J still exits when the config is too readable" "$rc" 0
has "J warns that it can be read by others" "$out" "can be read by others"
has "J names the setting that is exposed" "$out" "SNMP community"
has "J says how to fix it" "$out" "chmod 640 /srv/nw-readable/network.json"

# ---------------------------------------------------------------- K: upgrade and downgrade

# Re-running install.sh is the whole upgrade path, so it has to report what it replaced — the
# running version is read before the restart, which is the only moment it is still the old one.
reset_stub
rm -rf /srv/nw-up "$UNIT"
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-up SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8087 \
  bash "$copy_ok/install.sh" 2>&1)
is "K first install exits" "$?" 0
hasnt "K says nothing about a previous version on a fresh install" "$out" "was      "

"$NODE" -e '
  const file = process.argv[1];
  const pkg = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  pkg.version = "1.0.9";
  require("node:fs").writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
' /srv/nw-up/package.json
PATH="$H/stub-bin:$PATH" systemctl restart netwatch.service

out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-up SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8087 \
  bash "$copy_ok/install.sh" 2>&1)
is "K upgrade exits" "$?" 0
has "K reports the version it replaced" "$out" "was      1.0.9"
has "K reports the version now running" "$out" "version  $VERSION"

# The other direction is a checkout of an older tag on a host that has moved on, which should
# say so instead of looking like a normal upgrade.
"$NODE" -e '
  const file = process.argv[1];
  const pkg = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  pkg.version = "2.0.0";
  require("node:fs").writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
' /srv/nw-up/package.json
PATH="$H/stub-bin:$PATH" systemctl restart netwatch.service

out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-up SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8087 \
  bash "$copy_ok/install.sh" 2>&1)
is "K downgrade exits" "$?" 0
has "K warns when the checkout is older than what runs" "$out" "was running 2.0.0"

# ---------------------------------------------------------------- P: a release, downloaded

# A host with no checkout runs the script it downloaded, so that script fetches the release
# itself. Both fetches go over a loopback socket here — this namespace has no other network —
# through the same two URLs a mirror or a fork points elsewhere.
release_src=$H/release/netwatch-v9.9.9
mkdir -p "$release_src" "$H/http/tar.gz/refs/tags"
cp -a "$copy_ok/." "$release_src/"
rm -rf "$release_src/.git"
"$NODE" -e '
  const file = process.argv[1];
  const pkg = JSON.parse(require("node:fs").readFileSync(file, "utf8"));
  pkg.version = "9.9.9";
  require("node:fs").writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);
' "$release_src/package.json"
tar -czf "$H/http/tar.gz/refs/tags/v9.9.9" -C "$H/release" netwatch-v9.9.9

http_port=${HTTP_PORT:-8919}
http_pid=
stop_http() { [ -n "$http_pid" ] && kill "$http_pid" 2>/dev/null; http_pid=; }
trap 'stop_server; stop_http' EXIT
start_http() {
  "$NODE" -e '
    const http = require("node:http");
    const fs = require("node:fs");
    const path = require("node:path");
    const [dir, port] = process.argv.slice(1);
    http
      .createServer((req, res) => {
        const where = decodeURIComponent(req.url.split("?")[0]);
        const send = (status, body) => {
          res.writeHead(status, { "content-type": "application/octet-stream" });
          res.end(body);
        };
        // This repository publishes tags without releases, which is the case the fallback is for.
        if (where === "/api/tags") {
          send(200, JSON.stringify([{ name: "v9.9.9" }]));
          return;
        }
        const file = path.join(dir, where);
        if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
          send(404, "not found");
          return;
        }
        res.writeHead(200, { "content-type": "application/octet-stream" });
        fs.createReadStream(file).pipe(res);
      })
      .listen(Number(port), "127.0.0.1");
  ' "$1" "$2" > /dev/null 2>&1 &
  http_pid=$!
  for _ in $(seq 1 50); do
    if "$NODE" -e 'fetch(process.argv[1]).then(() => process.exit(0)).catch(() => process.exit(1))' \
      "http://127.0.0.1:$2/" 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  return 1
}

reset_stub
stop_http
start_http "$H/http" "$http_port" || bad "P no loopback server for the release fetch"
export NETWATCH_DOWNLOAD_BASE="http://127.0.0.1:$http_port/tar.gz"
export NETWATCH_API="http://127.0.0.1:$http_port/api"
rm -rf /srv/nw-rel "$UNIT" /etc/default/netwatch

out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-rel SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8093 \
  bash "$REPO/install.sh" --latest 2>&1)
rc=$?
is "P a release install exits" "$rc" 0
has "P downloads the tag the tag list named" "$out" "downloading http://127.0.0.1:$http_port/tar.gz/refs/tags/v9.9.9"
# The archive is that tag's own, so the version inside it is the one the tag names and there is
# nothing to warn about. The ping warning this run does print is the harness's missing ping, which
# is why this looks for the tag warning rather than for any warning.
hasnt "P stays quiet when the archive holds the version the tag names" "$out" "v9.9.9 names netwatch"
is "P installs the version in the archive" "$(cat /srv/nw-rel/VERSION 2>/dev/null)" 9.9.9
is "P restarts the service once" "$(grep -c restart "$STUB/restarts")" 1

# The same request twice fetches and unpacks the tag again — the version is only known once the
# archive has been read — but nothing is installed over it and the service is left alone.
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-rel SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8093 \
  bash "$REPO/install.sh" --latest 2>&1)
rc=$?
is "P a second release install exits" "$rc" 0
has "P says there is nothing to do" "$out" "already installed in /srv/nw-rel"
is "P leaves the service alone" "$(grep -c restart "$STUB/restarts")" 1

out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-rel SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8093 \
  bash "$REPO/install.sh" --latest --force 2>&1)
rc=$?
is "P --force installs it again" "$rc" 0
has "P reports the version it reinstalled" "$out" "version  9.9.9"
is "P restarts the service for --force" "$(grep -c restart "$STUB/restarts")" 2

# A tag that is not there has to say which URL answered what, because a proxy and a firewall
# both look like "nothing was installed".
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-rel SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8093 \
  bash "$REPO/install.sh" --release v0.0.0 2>&1)
rc=$?
is "P a release that is not there fails" "$([ "$rc" -ne 0 ] && echo yes)" yes
has "P names the URL" "$out" "refs/tags/v0.0.0"
has "P says what it answered" "$out" "status 404"

# The script on its own, with no checkout beside it, is the case this exists for: it installs the
# newest release without being told anything, and an archive already on disk stands in for the
# fetch when there is no way out to github.com.
alone=$H/alone
rm -rf "$alone" /srv/nw-alone
mkdir -p "$alone"
cp "$REPO/install.sh" "$alone/install.sh"
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-alone SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8094 \
  NETWATCH_TARBALL=$H/http/tar.gz/refs/tags/v9.9.9 bash "$alone/install.sh" 2>&1)
rc=$?
is "P a script on its own installs a release" "$rc" 0
has "P says which archive it used" "$out" "using $H/http/tar.gz/refs/tags/v9.9.9"
is "P installs from that archive" "$(cat /srv/nw-alone/VERSION 2>/dev/null)" 9.9.9

# An archive made with tar rather than by GitHub has the files at its root, which is the shape an
# operator air-gapping a host will produce.
tar -czf "$H/http/flat.tgz" -C "$copy_ok" --exclude=.git .
rm -rf /srv/nw-flat
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-flat SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8097 \
  NETWATCH_TARBALL=$H/http/flat.tgz bash "$REPO/install.sh" --release v9.9.9 2>&1)
rc=$?
is "P installs from an archive with the files at its root" "$rc" 0
is "P takes its version from that archive" "$(cat /srv/nw-flat/VERSION 2>/dev/null)" "$VERSION"
# That archive is this checkout's, so its version is $VERSION while the tag names 9.9.9: the tag is
# not what installed, and on a host with no way out the banner alone would never say so.
has "P warns when the archive is not the version the tag names" "$out" \
  "v9.9.9 names netwatch 9.9.9, but $H/http/flat.tgz holds $VERSION"

# A mirror's moving tag names no version for the archive to disagree with, so every install from it
# stays quiet rather than warning each time about a difference that is not one.
rm -rf /srv/nw-tag
out=$(PATH="$H/bin-noping" APP_DIR=/srv/nw-tag SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8095 \
  NETWATCH_TARBALL=$H/http/flat.tgz bash "$REPO/install.sh" --release vstable 2>&1)
rc=$?
is "P installs from a tag that names no version" "$rc" 0
hasnt "P stays quiet when the tag names no version" "$out" "names netwatch"

unset NETWATCH_DOWNLOAD_BASE NETWATCH_API
stop_http

help=$(PATH="$H/bin-noping" bash "$REPO/install.sh" --help 2>&1)
is "P help documents --latest" "$( [[ $help == *--latest* ]] && echo yes )" yes
is "P help documents --release" "$( [[ $help == *--release* ]] && echo yes )" yes
is "P help documents --force" "$( [[ $help == *--force* ]] && echo yes )" yes

out=$(PATH="$H/bin-noping" bash "$REPO/install.sh" --release 2>&1)
is "P --release without a tag is refused" "$?" 1
has "P asks for the tag" "$out" "--release needs a tag"

# The two ways a request can name a release twice: asking for the newest and a specific tag, and a
# tag that is really the next option on the line.
out=$(PATH="$H/bin-noping" bash "$REPO/install.sh" --latest --release v1.1.9 2>&1)
is "P --latest with --release is refused" "$?" 1
has "P says to pick one" "$out" "pick one of --latest and --release"

out=$(PATH="$H/bin-noping" bash "$REPO/install.sh" --release --force 2>&1)
is "P a tag that starts with a dash is refused" "$?" 1
has "P asks for the tag again" "$out" "--release needs a tag"

out=$(PATH="$H/bin-noping" bash "$REPO/install.sh" --nonsense 2>&1)
is "P an unknown option is refused" "$?" 1
has "P names the option" "$out" "unknown option: --nonsense"

# ---------------------------------------------------------------- R: a node that is not there yet

# install.sh links a node that lives outside /usr/bin into the path the unit execs, and it has to
# do that before it runs node to read the version out of the source: a host that keeps node
# anywhere else died at that read with `/usr/bin/node: No such file or directory` instead of
# installing. The stub PATH is the whole of what install.sh can see, so a node at the front of it
# is the only node this run can find.
reset_stub
rm -rf /srv/nw-node "$UNIT" /etc/default/netwatch "$H/relocated" "$H/bin-node"
mkdir -p "$H/relocated" "$H/bin-node"
ln -sfn "$NODE" "$H/bin-node/node"
out=$(PATH="$H/bin-node:$H/bin-noping" NODE="$H/relocated/node" \
  APP_DIR=/srv/nw-node SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8098 \
  bash "$REPO/install.sh" 2>&1)
rc=$?
is "R a node the unit cannot exec yet exits" "$rc" 0
has "R links that node where the unit looks" "$out" "linked $H/bin-node/node to $H/relocated/node"
is "R reads the version through the link" "$(cat /srv/nw-node/VERSION 2>/dev/null)" "$VERSION"

# ---------------------------------------------------------------- N: what the unit is allowed

# The sandbox is what lets a root-owned service run on a home network, and both of its costs are
# invisible until they bite: a capability the ping check needed, and a directory that is now
# read-only. The directives are asserted as rendered, then the capability arrangement is built by
# hand — nothing outside systemd applies AmbientCapabilities — and a real ping has to answer.
reset_stub
rm -rf /srv/nw-hard "$UNIT" /etc/default/netwatch
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-hard SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8089 \
  bash "$copy_ok/install.sh" 2>&1)
is "N install exits" "$?" 0
for directive in "NoNewPrivileges=true" "ProtectSystem=strict" "ProtectHome=true" \
  "PrivateTmp=true" "PrivateDevices=true" "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX" \
  "AmbientCapabilities=CAP_NET_RAW" "CapabilityBoundingSet=CAP_NET_RAW"; do
  line "$UNIT" "$directive"
done
line "$UNIT" "ReadWritePaths=/srv/nw-hard"

# Everything dropped except CAP_NET_RAW, which is exactly what the unit hands the service; the
# ping the monitor spawns inherits it from the ambient set. This copy's ping check is loopback.
# The installed config is group-only and this probe has no CAP_DAC_OVERRIDE to read past that, so
# it reads a copy root owns — the access the service's own user has to the config it was given.
cap_probe=$(cd /srv/nw-hard && CONFIG="$copy_ok/network.json" PATH="$H/bin-ping" \
  setpriv --inh-caps=+net_raw --ambient-caps=+net_raw --bounding-set=-all,+net_raw \
  "$NODE" server.js --probe 2>&1)
if [[ $cap_probe != *'✓ gateway (127.0.0.1)'* ]]; then
  printf 'install test: the probe under a restricted capability set said:\n%s\nsetpriv: %s\n' \
    "$cap_probe" "$(setpriv --version 2>&1 | head -1)" >&2
fi
has "N a ping check answers with only CAP_NET_RAW" "$cap_probe" "✓ gateway (127.0.0.1)"
# The other hosts are TCP, HTTP and SNMP to a network this namespace does not have, so they are
# expected to fail; what matters is that the ping is not among them.
hasnt "N and the ping is not one of the failures" "$cap_probe" "✗ gateway"

# ---------------------------------------------------------------- O: directories it has to write

# CONFIG and JOURNAL can be moved out of APP_DIR, and ProtectSystem=strict makes every directory
# the unit does not name read-only — the dashboard would stop saving and the journal would stop
# writing with nothing on screen to say why. The unit has to name them, which is what this checks.
reset_stub
rm -rf /srv/nw-elsewhere /srv/nw-journal /etc/nw-config "$UNIT" /etc/nw-moved.env
mkdir -p /etc/nw-config /srv/nw-journal
cp /srv/nw-hard/network.json /etc/nw-config/network.json
printf 'CONFIG=/etc/nw-config/network.json\nJOURNAL=/srv/nw-journal/journal.json\n' \
  > /etc/nw-moved.env
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-elsewhere ENV_FILE=/etc/nw-moved.env \
  SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8090 bash "$copy_ok/install.sh" 2>&1)
rc=$?
is "O install with a moved config and journal exits" "$rc" 0
line "$UNIT" "ReadWritePaths=/srv/nw-elsewhere -/etc/nw-config -/srv/nw-journal"
has "O serves the config it was pointed at" "$out" "serving on http://127.0.0.1:8090"
has "O starts the service with the moved settings" "$(cat "$STUB/env")" "CONFIG=/etc/nw-config/network.json"

# The same paths inside APP_DIR add nothing: the default install has to render the unit that
# ships, which the byte-for-byte check in A holds to.
reset_stub
rm -rf /srv/nw-inside "$UNIT" /etc/nw-inside.env
printf 'CONFIG=/srv/nw-inside/network.json\nJOURNAL=/srv/nw-inside/journal.json\n' \
  > /etc/nw-inside.env
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-inside ENV_FILE=/etc/nw-inside.env \
  SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8091 bash "$copy_ok/install.sh" 2>&1)
is "O install with those paths inside the app directory exits" "$?" 0
line "$UNIT" "ReadWritePaths=/srv/nw-inside"

# ProtectHome hides /home, so an install pointed there has to say so rather than serve a service
# that cannot read its own config. The install is expected to fail at the readiness probe; the
# warning is the assertion, because it is the only thing that explains the failure.
reset_stub
rm -rf /srv/nw-home "$UNIT" /etc/nw-home.env
printf 'CONFIG=/home/netwatch/network.json\n' > /etc/nw-home.env
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-home ENV_FILE=/etc/nw-home.env \
  SERVICE_USER=monitor SERVICE_GROUP=monitor PORT=8092 bash "$copy_ok/install.sh" 2>&1)
has "O warns about a config under /home" "$out" "is under /home, which the unit hides"

# ---------------------------------------------------------------- L: --uninstall

# Everything install.sh wrote has to come back out, including the account: a leftover nologin
# user is what anyone cleaning up by hand forgets. The account is removed first so this is the
# install's own account, homed where this install puts it, rather than one an earlier section
# made in another directory — uninstall only takes away the account it recognises.
reset_stub
rm -rf /srv/nw-rm /srv/monitor-home /etc/nw-rm.env "$UNIT"
# -f because a plain userdel refuses while any process holds the uid, and the uid useradd picks
# in the fake /etc is often one a real process on the host is already running as. install.sh's
# own uninstall retries with -f for the same reason.
if ! reason=$(userdel -f monitor 2>&1); then
  printf 'install test: no leftover monitor account to remove (%s)\n' "$reason" >&2
fi
groupdel monitor 2>/dev/null || true
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-rm ENV_FILE=/etc/nw-rm.env SERVICE_USER=monitor \
  SERVICE_GROUP=monitor PORT=8088 bash "$copy_ok/install.sh" 2>&1)
is "L install exits" "$?" 0
has "L documents --uninstall" "$(PATH="$H/bin-ping" bash "$copy_ok/install.sh" --help 2>&1)" "--uninstall"

out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-rm ENV_FILE=/etc/nw-rm.env SERVICE_USER=monitor \
  SERVICE_GROUP=monitor bash "$copy_ok/install.sh" --uninstall 2>&1)
rc=$?
is "L uninstall exits" "$rc" 0
if [ -e /srv/nw-rm ]; then bad "L left the app directory behind"; else ok "L removed the app directory, config and journal"; fi
if [ -e /etc/nw-rm.env ]; then bad "L left the settings file behind"; else ok "L removed the settings file"; fi
if [ -e "$UNIT" ]; then bad "L left the unit behind"; else ok "L removed the unit"; fi
if id -u monitor >/dev/null 2>&1; then
  bad "L left the service user behind"
  getent passwd monitor >&2
  printf '%s\n' "$out" >&2
else
  ok "L removed the service user"
fi
hasnt "L does not warn about the account it made" "$out" "leaving user monitor alone"
has "L says it is gone" "$out" "netwatch is uninstalled"

# ---------------------------------------------------------------- M: an account it did not create

# SERVICE_USER can name an account that was already on the host. This one is a system account in
# the service group with a nologin shell, so its home is the only thing marking it as not
# install.sh's: uninstall reports an account that does not look like the one it made and leaves it
# in place — with its group, which taking away would break it.
reset_stub
rm -rf /srv/nw-foreign /srv/monitor-home "$UNIT"
groupadd --system monitor
# A home under the scratch tree, so cleaning this account up with userdel -f cannot reach
# anything a real host keeps. It still differs from APP_DIR, which is the point.
useradd --system --gid monitor --home-dir /srv/monitor-home --shell /usr/sbin/nologin monitor
out=$(PATH="$H/bin-ping" APP_DIR=/srv/nw-foreign SERVICE_USER=monitor SERVICE_GROUP=monitor \
  bash "$copy_ok/install.sh" --uninstall 2>&1)
rc=$?
is "M uninstall over an account it did not create exits" "$rc" 0
if id -u monitor >/dev/null 2>&1; then ok "M kept the account that was here first"; else bad "M removed a foreign account"; fi
has "M says it is leaving that account alone" "$out" "leaving user monitor alone"
has "M names the home it expected" "$out" "/srv/nw-foreign"
has "M names the userdel to run by hand" "$out" "userdel monitor"
hasnt "M does not claim to have removed it" "$out" "removed user monitor"
if getent group monitor >/dev/null 2>&1; then ok "M kept the group that account still uses"; else bad "M removed a group in use"; fi
has "M still reports the uninstall" "$out" "netwatch is uninstalled"

# --uninstall cleans up after itself, so leave this one the way it was found.
userdel -f monitor 2>/dev/null || true
groupdel monitor 2>/dev/null || true

# ---------------------------------------------------------------- did anything run at all

if [ "$PASS" -lt "$MIN_CHECKS" ]; then
  bad "only $PASS of the $MIN_CHECKS checks ran, so this did not test an install"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
