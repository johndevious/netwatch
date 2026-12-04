#!/usr/bin/env bash
#
# The unit's sandbox is text to every other test: tests/install.test.sh renders it into a throwaway
# /etc with a stubbed systemctl, so not one line of it runs. This boots real systemd in a container,
# installs netwatch with install.sh inside it, and then asks the running service to do what the
# sandbox decides: verify the unit, save a host from the dashboard, reload it onto an edited config,
# write its journal, answer a ping, and fail to write outside the directories the unit names.
#
# Needs root and a Docker that can start a privileged container:
#
#   sudo bash tests/systemd.test.sh
#
set -uo pipefail

REPO=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
IMAGE=netwatch-systemd
NAME=netwatch-systemd
PORT=3000
# A run that exits early has still printed nothing wrong, so the checks themselves are counted: a
# truncated run cannot pass as a suite that tested everything.
MIN_CHECKS=24
PASS=0
FAIL=0
INSTALL_OUT=

# Without a container runtime there is nothing to boot, and saying that is clearer than a build
# that fails because the command is missing.
if ! command -v docker > /dev/null; then
  printf 'systemd test: needs docker and a privileged container; docker is not installed here\n' >&2
  exit 1
fi

ok() { PASS=$((PASS + 1)); printf 'PASS %s\n' "$*"; }
bad() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n' "$*"; }
has() { case "$2" in *"$3"*) ok "$1" ;; *) bad "$1 (missing: $3)" ;; esac; }
hasnt() { case "$2" in *"$3"*) bad "$1 (found: $3)" ;; *) ok "$1" ;; esac; }
is() { if [ "$2" = "$3" ]; then ok "$1 = $3"; else bad "$1 = $2, wanted $3"; fi; }

# What the install and the service had to say, printed only when something failed.
dump() {
  printf '\n--- install.sh ---\n%s\n' "$INSTALL_OUT"
  printf '\n--- status ---\n'
  docker exec "$NAME" systemctl --no-pager --full status netwatch.service || true
  printf '\n--- journal ---\n'
  docker exec "$NAME" journalctl -u netwatch.service --no-pager -n 60 || true
}

cleanup() {
  if [ "$FAIL" -ne 0 ]; then dump >&2; fi
  if command -v docker > /dev/null; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    if [ "$FAIL" -eq 0 ]; then docker rmi -f "$IMAGE" >/dev/null 2>&1 || true; fi
  fi
  return 0
}
trap cleanup EXIT

# ---------------------------------------------------------------- a host with systemd on it

if ! docker build -f "$REPO/tests/systemd.Dockerfile" -t "$IMAGE" "$REPO" > /tmp/netwatch-systemd-build.log 2>&1; then
  cat /tmp/netwatch-systemd-build.log
  bad "building the systemd image"
  exit 1
fi
ok "built $IMAGE"

# --privileged and the host cgroup tree are what a container needs to run systemd as PID 1. The
# checkout is read-only, because install.sh only reads from it.
if ! docker run -d --name "$NAME" --privileged --cgroupns=host \
  --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
  -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
  -v "$REPO:/src:ro" \
  "$IMAGE" > /dev/null; then
  bad "starting the systemd container"
  exit 1
fi

boot=
for _ in $(seq 1 60); do
  boot=$(docker exec "$NAME" systemctl is-system-running 2>/dev/null || true)
  case "$boot" in running | degraded) break ;; esac
  sleep 1
done
case "$boot" in
  running | degraded) ok "systemd came up ($boot)" ;;
  *)
    bad "systemd never came up (${boot:-no answer})"
    exit 1
    ;;
esac

# ---------------------------------------------------------------- install, and the unit it wrote

INSTALL_OUT=$(docker exec "$NAME" bash -c "cd /src && APP_DIR=/opt/netwatch PORT=$PORT bash install.sh" 2>&1)
rc=$?
is "install.sh inside the container exits" "$rc" 0
has "install.sh reports the service serving" "$INSTALL_OUT" "Netwatch is serving on http://127.0.0.1:$PORT"

# The installed unit, which is the file systemd loaded: the repo's copy is compared to it byte for
# byte by tests/install.test.sh, so there is nothing here for a second verify to find.
verify=$(docker exec "$NAME" systemd-analyze verify /etc/systemd/system/netwatch.service 2>&1)
rc=$?
is "systemd-analyze verify accepts the installed unit" "$rc" 0
[ -n "$verify" ] && printf '  verify said: %s\n' "$verify"

# The values systemd loaded, as opposed to the lines that asked for them. The writable path and the
# capabilities are checked below by what the service can and cannot do instead.
props=$(docker exec "$NAME" systemctl show -p ProtectSystem -p ProtectHome -p NoNewPrivileges \
  netwatch.service 2>&1)
has "ProtectSystem is strict in the loaded unit" "$props" "ProtectSystem=strict"
has "ProtectHome is on in the loaded unit" "$props" "ProtectHome=yes"
has "NoNewPrivileges is on in the loaded unit" "$props" "NoNewPrivileges=yes"

pid=$(docker exec "$NAME" systemctl show -p MainPID --value netwatch.service 2>/dev/null | tr -d '\r\n')
case "$pid" in
  '' | 0 | *[!0-9]*)
    bad "the service has no main pid (${pid:-none})"
    exit 1
    ;;
esac

# Bit 13 is CAP_NET_RAW and nothing else may be left: the bounding set of the process systemd
# started, not the line that asked for it.
has "the running process is bounded to CAP_NET_RAW alone" \
  "$(docker exec "$NAME" grep -E '^CapBnd' "/proc/$pid/status" 2>&1)" \
  "0000000000002000"

# ---------------------------------------------------------------- the mount namespace itself

# ProtectSystem=strict is a property of the service's own mount namespace, so that is where it has to
# be asked. The app directory write is what ReadWritePaths is for.
docker exec "$NAME" nsenter -t "$pid" -m -- touch /etc/netwatch-should-not-exist \
  > /tmp/netwatch-systemd-etc.log 2>&1
rc=$?
if [ "$rc" -eq 0 ]; then
  bad "the service wrote in /etc, so ProtectSystem=strict did not apply"
  docker exec "$NAME" rm -f /etc/netwatch-should-not-exist || true
else
  ok "the service's namespace refuses a write in /etc"
  has "and says why" "$(cat /tmp/netwatch-systemd-etc.log)" "Read-only file system"
fi

if docker exec "$NAME" nsenter -t "$pid" -m -- sh -c \
  'touch /opt/netwatch/.write-probe && rm /opt/netwatch/.write-probe' > /tmp/netwatch-systemd-app.log 2>&1; then
  ok "the service's namespace can write the app directory"
else
  bad "the app directory is not writable inside the sandbox"
  cat /tmp/netwatch-systemd-app.log
fi

# ---------------------------------------------------------------- a save from the dashboard

add=$(docker exec -e PORT="$PORT" "$NAME" node /src/tests/systemd-check.js add 2>&1)
is "a save from the dashboard answers 201" "$(printf '%s\n' "$add" | head -1)" 201

has "the new node reached network.json on disk" \
  "$(docker exec "$NAME" cat /opt/netwatch/network.json 2>&1)" \
  '"ci-switch"'
is "network.json is still private" \
  "$(docker exec "$NAME" stat -c %a /opt/netwatch/network.json 2>/dev/null)" 640
is "the save kept the file it replaced" \
  "$(docker exec "$NAME" sh -c 'ls -1 /opt/netwatch/netwatch-history' 2>/dev/null | grep -c '\.json$')" 1
is "the history directory is private" \
  "$(docker exec "$NAME" stat -c %a /opt/netwatch/netwatch-history 2>/dev/null)" 700
is "each kept version is private" \
  "$(docker exec "$NAME" sh -c 'stat -c %a /opt/netwatch/netwatch-history/*.json' 2>/dev/null)" 600

# ---------------------------------------------------------------- a reload, which runs ExecReload

# `systemctl reload` is the one line of the unit nothing else here executes: verify reads it, and a
# container without procps is the only reason /bin/kill was ever noticed to be missing from it. So
# the installed config is edited on disk and the running service is reloaded, which has to adopt it
# without becoming a different process.
reload_title='Reloaded by the sandbox'
if docker exec "$NAME" node -e '
  const fs = require("node:fs");
  const file = "/opt/netwatch/network.json";
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.title = process.argv[1];
  // In place, so the mode and owner install.sh gave it stay as they are.
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
' "$reload_title" > /tmp/netwatch-systemd-edit.log 2>&1; then
  reload_before=$(docker exec "$NAME" systemctl show -p MainPID --value netwatch.service 2>/dev/null | tr -d '\r\n')
  reload_out=$(docker exec "$NAME" systemctl reload netwatch.service 2>&1)
  rc=$?
  is "systemctl reload runs the unit's ExecReload" "$rc" 0
  [ -n "$reload_out" ] && printf '  reload said: %s\n' "$reload_out"

  reloaded=no
  for _ in $(seq 1 20); do
    answer=$(docker exec -e PORT="$PORT" "$NAME" node /src/tests/systemd-check.js state 2>/dev/null)
    case "$answer" in
      *"\"title\":\"$reload_title\""*) reloaded=yes; break ;;
    esac
    sleep 0.5
  done
  is "the reload adopted the edited config" "$reloaded" yes
  [ "$reloaded" = yes ] || printf '  last state: %s\n' "${answer:-none}"

  is "the service was reloaded rather than replaced" \
    "$(docker exec "$NAME" systemctl show -p MainPID --value netwatch.service 2>/dev/null | tr -d '\r\n')" \
    "$reload_before"
  is "and is still running" "$(docker exec "$NAME" systemctl is-active netwatch.service 2>/dev/null)" active
else
  bad "could not edit the installed config for the reload"
  cat /tmp/netwatch-systemd-edit.log
fi

# ---------------------------------------------------------------- the journal

# The journal is written on a 5 s debounce, so this waits for the write the sandbox has to allow.
sleep 6
answer=$(docker exec -e PORT="$PORT" "$NAME" node /src/tests/systemd-check.js state 2>&1)
rc=$?
# Without this, a service that stopped answering would leave the next line asserting against an
# error message, which says nothing about savedAt and would pass.
is "the service still answers after the save" "$rc" 0
hasnt "the journal reached the disk rather than only memory" "$answer" '"savedAt":null'
if docker exec "$NAME" test -s /opt/netwatch/netwatch.journal.json; then
  ok "the journal file is on disk and not empty"
else
  bad "the journal file is missing or empty"
fi

# ---------------------------------------------------------------- the capability, live

# The capability exists for one check and demo mode never runs it, so the config is replaced with a
# live ping at loopback and adopted by a restart. The answer comes from ping running as the service
# user with only CAP_NET_RAW left in its bounding set.
if docker exec -i "$NAME" sh -c 'cat > /opt/netwatch/live.json' <<'JSON'
{
  "title": "Sandbox",
  "mode": "live",
  "pollMs": 1000,
  "timeoutMs": 1000,
  "nodes": [
    {
      "id": "lo",
      "name": "loopback",
      "kind": "server",
      "tier": 1,
      "check": { "type": "ping", "host": "127.0.0.1" }
    }
  ]
}
JSON
then
  docker exec "$NAME" sh -c 'chown netwatch:netwatch /opt/netwatch/live.json && chmod 640 /opt/netwatch/live.json'
  printf 'CONFIG=/opt/netwatch/live.json\nMODE=live\n' \
    | docker exec -i "$NAME" sh -c 'cat >> /etc/default/netwatch'
  docker exec "$NAME" systemctl restart netwatch.service
else
  bad "could not write a live config into the app directory"
fi

online=no
for _ in $(seq 1 30); do
  answer=$(docker exec -e PORT="$PORT" "$NAME" node /src/tests/systemd-check.js state 2>/dev/null)
  case "$answer" in
    *'"name":"loopback","status":"online"'*)
      online=yes
      break
      ;;
  esac
  sleep 1
done
is "a ping check answers under the sandbox" "$online" yes
[ "$online" = yes ] || printf '  last state: %s\n' "${answer:-none}"

# ---------------------------------------------------------------- did anything run at all

if [ "$PASS" -lt "$MIN_CHECKS" ]; then
  bad "only $PASS of the $MIN_CHECKS checks ran, so this did not test the sandbox"
fi

printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
