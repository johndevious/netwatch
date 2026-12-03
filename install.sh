#!/usr/bin/env bash
#
# Installs Netwatch as a systemd service: the app under /opt/netwatch, a `netwatch` system
# user, and netwatch.service enabled to start at boot.
#
#   sudo ./install.sh
#
# Re-running upgrades the code and restarts the service. An existing network.json and journal
# are left in place, so an upgrade never resets a monitor that is already configured.
#
# APP_DIR, UNIT_FILE, SERVICE_USER, SERVICE_GROUP, PORT and NODE can be overridden, for
# packaging and for tests.

set -euo pipefail

APP_DIR=${APP_DIR:-/opt/netwatch}
UNIT_FILE=${UNIT_FILE:-/etc/systemd/system/netwatch.service}
SERVICE_USER=${SERVICE_USER:-netwatch}
SERVICE_GROUP=${SERVICE_GROUP:-$SERVICE_USER}
PORT=${PORT:-3000}
NODE=${NODE:-/usr/bin/node}

say() { printf '==> %s\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
SRC=$PWD

[ "$(id -u)" -eq 0 ] || die "needs root: sudo ./install.sh"
[ -d /run/systemd/system ] || die "systemd is not running on this host"

for file in server.js package.json network.json netwatch.service lib public; do
  [ -e "$SRC/$file" ] || die "$file is missing from $SRC — run this from a checkout"
done

# The unit execs /usr/bin/node and ProtectHome keeps it out of home directories, so a node
# installed elsewhere (a tarball, /usr/local) is linked in rather than assumed to be on the
# service's PATH.
if [ ! -x "$NODE" ]; then
  found=$(command -v node) || die "no node on PATH — Netwatch needs Node 22 or newer"
  ln -sfn "$found" "$NODE"
  say "linked $found to $NODE"
fi
version=$("$NODE" -p 'process.versions.node')
[ "${version%%.*}" -ge 22 ] || die "$NODE is $version; Netwatch needs Node 22 or newer"

say "checking $SRC/network.json"
"$NODE" server.js --check >/dev/null || die "network.json failed its check — run node server.js --check to see why"

# The unit sets User= and Group= explicitly, so both have to exist — a system useradd does not
# create a matching group on every distro, and without it `install -g` and the unit's Group= fail.
if getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
  say "group $SERVICE_GROUP already exists"
else
  groupadd --system "$SERVICE_GROUP"
  say "created group $SERVICE_GROUP"
fi

if id -u "$SERVICE_USER" >/dev/null 2>&1; then
  say "user $SERVICE_USER already exists"
else
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  say "created user $SERVICE_USER"
fi

install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0755 "$APP_DIR" "$APP_DIR/lib" "$APP_DIR/public"
install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$SRC/server.js" "$SRC/package.json" "$APP_DIR/"
install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$SRC"/lib/*.js "$APP_DIR/lib/"
install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$SRC"/public/* "$APP_DIR/public/"

if [ -f "$APP_DIR/network.json" ]; then
  say "keeping the existing $APP_DIR/network.json"
else
  install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$SRC/network.json" "$APP_DIR/"
fi

# ping checks shell out to `ping`, so a host with one is monitored as offline ("ping command not
# found") without it. Demo mode never runs them, so this warns rather than fails and the rest of
# the install still comes up.
if ! command -v ping >/dev/null 2>&1; then
  ping_hosts=$("$NODE" -e '
    const config = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const hosts = (config.nodes || []).filter((node) => node.check && node.check.type === "ping");
    if (hosts.length) process.stdout.write(hosts.map((node) => node.name || node.id).join(", "));
  ' < "$APP_DIR/network.json") || ping_hosts=
  if [ -n "$ping_hosts" ]; then
    printf 'install: warning: no ping on PATH, and these hosts use a ping check:\n  %s\n' "$ping_hosts" >&2
    printf 'install: they report "ping command not found" in live mode until iputils-ping is installed\n' >&2
  fi
fi

# The unit ships as a working default on its own — the README tells people to copy it by hand —
# so the overrides above are applied to it here rather than living in it as placeholders: each
# value replaces the default already on its line, and a template that has lost that line fails
# the install instead of installing a unit pointed at a directory the app is not in.
say "rendering $UNIT_FILE"
unit_tmp=$(mktemp)
if ! APP_DIR="$APP_DIR" SERVICE_USER="$SERVICE_USER" SERVICE_GROUP="$SERVICE_GROUP" PORT="$PORT" \
  "$NODE" -e '
    const fs = require("node:fs");
    let text = fs.readFileSync(0, "utf8");
    const lines = {
      User: process.env.SERVICE_USER,
      Group: process.env.SERVICE_GROUP,
      WorkingDirectory: process.env.APP_DIR,
      ReadWritePaths: process.env.APP_DIR,
    };
    for (const [key, value] of Object.entries(lines)) {
      const line = new RegExp(`^${key}=.*$`, "m");
      if (!line.test(text)) throw new Error(`netwatch.service has no ${key}= line`);
      text = text.replace(line, () => `${key}=${value}`);
    }
    const port = /^(Environment=.*\bPORT=)\d+$/m;
    if (!port.test(text)) throw new Error("netwatch.service sets no PORT= in its Environment=");
    text = text.replace(port, (_, head) => `${head}${process.env.PORT}`);
    process.stdout.write(text);
  ' < "$SRC/netwatch.service" > "$unit_tmp"
then
  rm -f "$unit_tmp"
  die "could not render netwatch.service"
fi
install -m 0644 "$unit_tmp" "$UNIT_FILE"
rm -f "$unit_tmp"
say "installed $UNIT_FILE"

systemctl daemon-reload
systemctl enable netwatch.service >/dev/null
systemctl restart netwatch.service
say "started netwatch.service"

# Started is not the same as serving: the unit has to be active and the API has to answer on
# the port the unit sets, so a port already held by something else cannot pass the check. The
# probe reads $PORT — the same value that was just rendered into the unit — so moving the
# service off 3000 does not turn a working install into "did not answer on port 3000".
for _ in $(seq 1 15); do
  if systemctl is-active --quiet netwatch.service 2>/dev/null \
    && "$NODE" -e "fetch('http://127.0.0.1:${PORT}/api/state').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
    printf '\nNetwatch is serving on http://127.0.0.1:%s\n\n' "$PORT"
    printf '  config   %s/network.json\n' "$APP_DIR"
    printf '  journal  %s/netwatch.journal.json\n' "$APP_DIR"
    printf '  unit     %s\n\n' "$UNIT_FILE"
    exit 0
  fi
  sleep 1
done

systemctl --no-pager --full status netwatch.service || true
journalctl -u netwatch.service -n 20 --no-pager || true
die "netwatch.service did not answer on port $PORT"
