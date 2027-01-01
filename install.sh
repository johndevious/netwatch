#!/usr/bin/env bash
#
# Installs Netwatch as a systemd service: the app under /opt/netwatch, a `netwatch` system
# user, and netwatch.service enabled to start at boot.
#
#   sudo ./install.sh                    install or upgrade from this checkout
#   sudo ./install.sh --latest           install the newest release, downloading it here
#   sudo ./install.sh --release v1.1.9   install that release, downloading it here
#   sudo ./install.sh --uninstall        remove everything it installed
#
# Re-running upgrades the code and restarts the service. An existing network.json and journal
# are left in place, so an upgrade never resets a monitor that is already configured; both are
# removed by --uninstall, so copy them first if they matter.
#
# A release install fetches the tag's source tarball from GitHub, so the host needs no checkout and
# no git — running this script on its own is the case it exists for, and the newest release is what
# it installs then. A host that already has the version --release/--latest names is left alone
# unless --force is given.
#
# APP_DIR, UNIT_FILE, ENV_FILE, SERVICE_USER, SERVICE_GROUP, PORT and NODE can be overridden,
# for packaging and for tests.

set -euo pipefail

APP_DIR=${APP_DIR:-/opt/netwatch}
UNIT_FILE=${UNIT_FILE:-/etc/systemd/system/netwatch.service}
ENV_FILE=${ENV_FILE:-/etc/default/netwatch}
SERVICE_USER=${SERVICE_USER:-netwatch}
SERVICE_GROUP=${SERVICE_GROUP:-$SERVICE_USER}
PORT=${PORT:-3000}
NODE=${NODE:-/usr/bin/node}

say() { printf '==> %s\n' "$*"; }
die() { printf 'install: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo ./install.sh [--latest | --release TAG | --force | --uninstall | --help]

Installs Netwatch as a systemd service, or upgrades the one that is already here. Re-running
keeps network.json, the journal and the service settings file.

With no option the code comes from the directory this script is in, which is what a checkout
has; a script on its own has none, so it downloads the newest release instead.

  --latest     download and install the newest release, or the newest tag when the repository
               publishes no releases
  --release    download that tag instead, with or without the v: --release v1.1.9
  --force      install even when that version is the one already here
  --uninstall  stop and disable the service, and remove the unit, the app directory (including
               network.json and the journal), the settings file and the account this script
               created; an account that does not look like it is reported and left alone

NETWATCH_TARBALL points at a release archive on disk or at a URL, for a host with no way out to
github.com; NETWATCH_DOWNLOAD_BASE and NETWATCH_API are where the tarball and the tag come from,
which is a mirror or a fork rather than github.com.

APP_DIR, UNIT_FILE, ENV_FILE, SERVICE_USER, SERVICE_GROUP, PORT and NODE can be overridden for
packaging, and to point --uninstall at a non-default install.
EOF
}

# The account install.sh makes is a system user in the service group, homed at APP_DIR, with a
# nologin shell. SERVICE_USER can also name an account that was on the host before netwatch — a
# package's user, a human — and deleting that is not clean-up. kept_reason says which property
# did not match, so the warning can name it instead of listing the shape and leaving the reader
# to work out the difference.
kept_reason=''
looks_installed() {
  local entry uid group home shell
  entry=$(getent passwd "$SERVICE_USER" 2>/dev/null) || {
    kept_reason='there is no such account'
    return 1
  }
  IFS=: read -r _ _ uid _ _ home shell <<< "$entry" || return 1
  group=$(id -gn "$SERVICE_USER" 2>/dev/null) || group=
  if [ "$uid" -ge 1000 ]; then
    kept_reason="uid $uid is not a system uid"
    return 1
  fi
  # A trailing slash is the same directory, and useradd stores APP_DIR as it was written.
  if [ "${home%/}" != "${APP_DIR%/}" ]; then
    kept_reason="homed at ${home:-(no home)}, not $APP_DIR"
    return 1
  fi
  if [ "$group" != "$SERVICE_GROUP" ]; then
    kept_reason="primary group ${group:-(none)}, not $SERVICE_GROUP"
    return 1
  fi
  case "$shell" in */nologin | */false) return 0 ;; esac
  kept_reason="shell ${shell:-(none)} is not a nologin shell"
  return 1
}

uninstall() {
  [ "$(id -u)" -eq 0 ] || die "needs root: sudo ./install.sh --uninstall"

  account_kept=

  if [ -f "$UNIT_FILE" ]; then
    systemctl disable --now netwatch.service >/dev/null 2>&1 || true
    rm -f -- "$UNIT_FILE"
    systemctl daemon-reload >/dev/null 2>&1 || true
    say "removed $UNIT_FILE"
  fi
  if [ -d "$APP_DIR" ]; then
    say "removing $APP_DIR — network.json and the journal are inside it"
    rm -rf -- "$APP_DIR"
  fi
  if [ -e "$ENV_FILE" ]; then
    rm -f -- "$ENV_FILE"
    say "removed $ENV_FILE"
  fi
  # A leftover nologin account is exactly what someone cleaning up by hand forgets, and it is
  # the half of this that leaves a trace in /etc/passwd years later. Only the account this script
  # made is removed, though: an account that merely has the same name is someone else's.
  if id -u "$SERVICE_USER" >/dev/null 2>&1; then
    if ! looks_installed; then
      printf 'install: warning: leaving user %s alone — %s\n' "$SERVICE_USER" "$kept_reason" >&2
      printf 'install: install.sh creates a system user in group %s, homed at %s, with a nologin shell; re-run --uninstall with the APP_DIR it was installed with, or remove this one with userdel %s\n' \
        "$SERVICE_GROUP" "$APP_DIR" "$SERVICE_USER" >&2
      account_kept=1
    elif reason=$(userdel "$SERVICE_USER" 2>&1); then
      say "removed user $SERVICE_USER"
    # The service is stopped by now, but something can still hold the uid: a stray process that
    # outlived it, or an id that was already in use on this host when the account was made.
    # The account is still install.sh's to remove, so force it rather than leave it behind.
    elif reason=$(userdel -f "$SERVICE_USER" 2>&1); then
      say "removed user $SERVICE_USER (something still held its uid)"
    else
      printf 'install: warning: could not remove user %s (%s) — remove it with userdel\n' \
        "$SERVICE_USER" "${reason:-userdel failed}" >&2
    fi
  fi
  # The group goes with that account. Taking it away while an account still uses it fails anyway,
  # and it is not this script's group when the account was not its to remove.
  if [ -z "$account_kept" ] && getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
    groupdel "$SERVICE_GROUP" 2>/dev/null || true
  fi
  say "netwatch is uninstalled"
  exit 0
}

# The two places a release is fetched from: the tag's source tarball, and the API that says which
# tag to install. A mirror, a proxy or a fork sets both — neither is derived from the other.
DOWNLOAD_BASE=${NETWATCH_DOWNLOAD_BASE:-https://codeload.github.com/johndevious/netwatch/tar.gz}
API_BASE=${NETWATCH_API:-https://api.github.com/repos/johndevious/netwatch}

# The tag --latest installs: the newest release, and the tag list itself only for a repository
# that publishes no releases — asking for a release there answers 404, which is not "there is
# nothing newer". A release is preferred, so a tag cut after the last release is not what this
# returns; --release names that one.
latest_tag() {
  NETWATCH_API=$API_BASE "$NODE" -e '
    const base = process.env.NETWATCH_API;
    const headers = { "user-agent": "netwatch-install" };
    const ask = async (where) => {
      const url = `${base}/${where}`;
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`${url} — status ${res.status}`);
      return res.json();
    };
    ask("releases/latest")
      .then((release) => release.tag_name)
      .catch(() => ask("tags?per_page=1").then((tags) => (tags[0] || {}).name))
      .then((tag) => {
        if (!tag) throw new Error(`no tag at ${base}`);
        process.stdout.write(String(tag));
      })
      .catch((error) => {
        process.stderr.write(`install: ${error.message}\n`);
        process.exit(1);
      });
  '
}

# One archive, either the one the operator already has or the tag's source tarball. A tarball on
# disk is copied, since the unpack and the install are the same steps either way.
download_release() {
  local into=$1 tag=$2 url
  if [ -n "${NETWATCH_TARBALL:-}" ]; then
    say "using $NETWATCH_TARBALL"
    case "$NETWATCH_TARBALL" in
      *://*) url=$NETWATCH_TARBALL ;;
      *)
        cp -- "$NETWATCH_TARBALL" "$into" || die "cannot read $NETWATCH_TARBALL"
        return 0
        ;;
    esac
  else
    url=$DOWNLOAD_BASE/refs/tags/$tag
    say "downloading $url"
  fi
  "$NODE" -e '
    const fs = require("node:fs");
    const [url, into] = process.argv.slice(1);
    const headers = { "user-agent": "netwatch-install" };
    fetch(url, { redirect: "follow", headers })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error(`status ${res.status}`))))
      .then((body) => fs.writeFileSync(into, Buffer.from(body)))
      .catch((error) => {
        process.stderr.write(`install: ${url} — ${error.message}\n`);
        process.exit(1);
      });
  ' "$url" "$into" || die "could not fetch $url"
}

mode=checkout
release_tag=
force=
while [ $# -gt 0 ]; do
  case "$1" in
    --help | -h)
      usage
      exit 0
      ;;
    --uninstall) uninstall ;;
    --latest)
      [ "$mode" = release ] && die "pick one of --latest and --release"
      mode=release
      shift
      ;;
    --release)
      [ -n "${2:-}" ] || die "--release needs a tag, e.g. --release v1.1.9"
      case "$2" in -*) die "--release needs a tag, e.g. --release v1.1.9" ;; esac
      [ "$mode" = release ] && die "pick one of --latest and --release"
      mode=release
      # 1.1.9 and v1.1.9 are the same tag, and GitHub publishes it with the v.
      release_tag=v${2#v}
      shift 2
      ;;
    --force)
      force=1
      shift
      ;;
    *) die "unknown option: $1 — try --help" ;;
  esac
done

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
here=$PWD
SRC=$here

[ "$(id -u)" -eq 0 ] || die "needs root: sudo ./install.sh"
[ -d /run/systemd/system ] || die "systemd is not running on this host"

# The unit execs /usr/bin/node and ProtectHome keeps it out of home directories, so a node
# installed elsewhere (a tarball, /usr/local) is linked in rather than assumed to be on the
# service's PATH. This comes before the download below, because node is what fetches it.
if [ ! -x "$NODE" ]; then
  found=$(command -v node) || die "no node on PATH — Netwatch needs Node 22 or newer"
  ln -sfn "$found" "$NODE"
  say "linked $found to $NODE"
fi
version=$("$NODE" -p 'process.versions.node')
[ "${version%%.*}" -ge 22 ] || die "$NODE is $version; Netwatch needs Node 22 or newer"

# A script on its own has no checkout beside it, which is the case a release install is for: the
# tarball is fetched and unpacked, and everything below runs against that copy exactly as it runs
# against a checkout. The download comes after the node check because node is what fetches it.
workdir=
trap '[ -n "$workdir" ] && rm -rf -- "$workdir"' EXIT
if [ "$mode" = release ] || [ ! -e "$here/server.js" ]; then
  mode=release
  command -v tar >/dev/null 2>&1 || die "tar is needed to unpack a release"
  workdir=$(mktemp -d)
  if [ -z "$release_tag" ] && [ -z "${NETWATCH_TARBALL:-}" ]; then
    say "asking $API_BASE which release is newest"
    release_tag=$(latest_tag) || die "could not ask for the newest release — pass --release <tag>"
  fi
  download_release "$workdir/release.tar.gz" "$release_tag"
  tar -xzf "$workdir/release.tar.gz" -C "$workdir" || die "could not unpack the release archive"
  # GitHub's tarball is one directory named after the tag; an archive made by hand may hold the
  # files at its root, which is the same source one level up.
  SRC=
  if [ -e "$workdir/server.js" ]; then
    SRC=$workdir
  else
    for candidate in "$workdir"/*/; do
      [ -d "$candidate" ] && SRC=${candidate%/}
      break
    done
  fi
  [ -n "$SRC" ] || die "the release archive held no directory"
  say "installing from $SRC"
fi

for file in server.js package.json network.json netwatch.service lib public; do
  [ -e "$SRC/$file" ] || die "$file is missing from $SRC"
done

# Everything below reads the source as the working directory — the config check and the ping probe
# run `node server.js` from it — so the release copy is entered the same way a checkout is.
cd -- "$SRC"
netwatch_version=$("$NODE" -p 'require("./package.json").version')

# --release names a tag, but what installs is whatever the archive holds: a stale mirror, or an
# archive rolled by hand for a host with no way out, can hold a version the tag does not name, and
# that host is the one where nobody notices. This comes before the skip below, because "that
# version is already installed" would otherwise be the only thing said about it.
tag_version=${release_tag#v}
if [ -n "$release_tag" ] && [ "$tag_version" != "$netwatch_version" ]; then
  case "$tag_version" in
    # A tag that does not look like a version — a moving `stable`, say — names none to compare.
    [0-9]*.[0-9]*)
      printf 'install: warning: %s names netwatch %s, but %s holds %s — the archive decides what installs, so check it is the build cut at that tag\n' \
        "$release_tag" "$tag_version" "${NETWATCH_TARBALL:-$DOWNLOAD_BASE/refs/tags/$release_tag}" \
        "$netwatch_version" >&2
      ;;
  esac
fi

# A release install asks for a version, so a host that already has it has nothing to fetch and
# nothing to restart. A checkout does not: its code can be newer than the version still in its
# package.json, so re-running it from a directory always installs what is in that directory.
if [ "$mode" = release ] && [ -z "$force" ] && [ -f "$UNIT_FILE" ] && [ -f "$APP_DIR/VERSION" ] \
  && id -u "$SERVICE_USER" >/dev/null 2>&1 \
  && [ "$(cat "$APP_DIR/VERSION")" = "$netwatch_version" ]; then
  say "netwatch $netwatch_version is already installed in $APP_DIR — nothing to do"
  if ! systemctl is-active --quiet netwatch.service 2>/dev/null; then
    printf 'install: the service is not running — systemctl start netwatch.service, or --force to install again\n' >&2
  fi
  exit 0
fi

say "checking $SRC/network.json"
# This is the template that gets installed, not a config anything is serving yet: it is copied
# 0640 below and the installed copy is the one checked for exposure. Saying so is what keeps the
# check quiet about it, rather than a warning that guesses from the file's path.
NETWATCH_CONFIG_TEMPLATE=1 "$NODE" server.js --check >/dev/null \
  || die "network.json failed its check — run node server.js --check to see why"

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

# The version that was installed, where a host can find it without a working service: the unit's
# ExecStart, a dead process or a stopped unit all still have this file to read.
version_tmp=$(mktemp)
printf '%s\n' "$netwatch_version" > "$version_tmp"
install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0644 "$version_tmp" "$APP_DIR/VERSION"
rm -f "$version_tmp"

differs() { [ -n "$1" ] && [ "$1" != "$2" ]; }

if [ -f "$APP_DIR/network.json" ]; then
  say "keeping the existing $APP_DIR/network.json"
else
  # The config can carry a webhook or heartbeat URL with a token and SNMP communities, so it is not
  # world-readable: only the account the service runs as reads it, and it has to write the file
  # itself when the dashboard changes something.
  install -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0640 "$SRC/network.json" "$APP_DIR/"
fi

# A host installed before that change has this file 0644, so say what is exposed rather than
# assume an upgrade made it private.
secrets=$("$NODE" -e '
  const fs = require("node:fs");
  const file = process.argv[1];
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  const secrets = [];
  if (typeof (config.alerts || {}).webhook === "string" && config.alerts.webhook.trim()) {
    secrets.push("alerts.webhook");
  }
  if (config.heartbeat && typeof config.heartbeat.url === "string" && config.heartbeat.url.trim()) {
    secrets.push("heartbeat.url");
  }
  for (const node of config.nodes || []) {
    if (node.check && node.check.community) secrets.push(`${node.name || node.id}\u2019s SNMP community`);
  }
  const mode = fs.statSync(file).mode & 0o777;
  if (secrets.length && mode & 0o004) {
    process.stdout.write(`${secrets.join(", ")} can be read by others in ${file} (${mode.toString(8)})\n`);
  }
' "$APP_DIR/network.json" 2>/dev/null) || secrets=
if [ -n "$secrets" ]; then
  printf 'install: warning: %s' "$secrets" >&2
  printf 'install: chmod 640 %s, or move those values to NETWATCH_WEBHOOK / NETWATCH_HEARTBEAT / NETWATCH_SNMP_COMMUNITY\n' "$APP_DIR/network.json" >&2
fi

# ping is the one check that depends on the host rather than on the config: a missing binary, a
# ping without CAP_NET_RAW, a busybox build that rejects the timeouts, or a host that is simply
# down all look identical from `command -v ping`. So the checks themselves are run once, against
# the config that is about to serve, and a failure is a warning rather than an error — demo mode
# never runs them, and the rest of the install is still worth having.
ping_hosts=$("$NODE" -e '
  const config = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const hosts = (config.nodes || []).filter((node) => node.check && node.check.type === "ping");
  if (hosts.length) process.stdout.write(`${hosts.map((node) => node.name || node.id).join("\n")}\n`);
' < "$APP_DIR/network.json") || ping_hosts=

if [ -n "$ping_hosts" ]; then
  say "probing the ping checks in $APP_DIR/network.json"
  probe_out=$(CONFIG="$APP_DIR/network.json" "$NODE" server.js --probe 2>&1) || true
  # The probe reports every host, so the failures are narrowed back to the ping hosts: another
  # host being down at install time is not what this warning is about.
  failed=$(printf '%s\n' "$probe_out" | PING_NAMES="$ping_hosts" "$NODE" -e '
    const names = process.env.PING_NAMES.split("\n").filter(Boolean);
    const lines = require("node:fs").readFileSync(0, "utf8").split("\n");
    const failures = lines.filter(
      (line) => line.startsWith("\u2717") && names.some((name) => line.startsWith(`\u2717 ${name} (`)),
    );
    if (failures.length) process.stdout.write(failures.join("\n"));
  ')
  if [ -n "$failed" ]; then
    printf 'install: warning: these ping checks failed when probed live:\n' >&2
    while IFS= read -r line; do printf '  %s\n' "$line" >&2; done <<< "$failed"
    printf 'install: they read as offline in live mode until that is fixed\n' >&2
    command -v ping >/dev/null 2>&1 \
      || printf 'install: there is no ping on PATH — install iputils-ping or the equivalent\n' >&2
  fi
fi

# Service settings get a file of their own, which the unit reads before its Environment= lines:
# mode, config and journal paths, the webhook and heartbeat URLs, the SNMP community. It is
# created once and never replaced, so an upgrade that rewrites the unit leaves the operator's
# settings alone.
if [ -f "$ENV_FILE" ]; then
  say "keeping the existing $ENV_FILE"
  # An install from before this file was 0640 left it world-readable, which is the one property
  # that matters when a webhook or heartbeat URL in there carries a token. Everything outside 0640 is dropped
  # and nothing is ever added, so a file an operator made stricter stays stricter.
  env_mode=$(stat -c %a "$ENV_FILE" 2>/dev/null) || env_mode=
  if [ -n "$env_mode" ]; then
    env_tight=$((8#$env_mode & 8#640))
    if [ "$env_tight" -ne "$((8#$env_mode))" ]; then
      chmod "$(printf '%04o' "$env_tight")" "$ENV_FILE"
      say "tightened $ENV_FILE to $(printf '%04o' "$env_tight")"
    fi
  fi
else
  env_tmp=$(mktemp)
  cat > "$env_tmp" <<'EOF'
# Netwatch service settings, read by netwatch.service before its own Environment= lines.
# install.sh creates this file once and never rewrites it, so anything set here survives an
# upgrade. Uncomment a line to set it.
#
# It is created 0640 and owned by root and the service group, so a webhook or heartbeat URL
# carrying a token stays out of world read.
#
# HOST and PORT are not set here: the unit pins HOST, and install.sh renders the port into that
# line and then waits for the service on it, so moving it is `sudo PORT=8081 ./install.sh`.
#
# MODE=live
# CONFIG=/opt/netwatch/network.json
# JOURNAL=/opt/netwatch/netwatch.journal.json
# The unit runs with the filesystem read-only except the app directory and whatever these two
# point into, so install.sh renders those directories into ReadWritePaths= when they are moved
# out of it — otherwise a saved config or a written journal would fail with nothing saying why.
# NETWATCH_WEBHOOK=https://example.invalid/netwatch
# Format for the env webhook above: json (the default), slack, discord, ntfy or gotify.
# NETWATCH_WEBHOOK_FORMAT=json
# NETWATCH_HEARTBEAT=https://example.invalid/ping
# NETWATCH_SMTP_PASSWORD=change-me
# NETWATCH_SNMP_COMMUNITY=public
#
# NETWATCH_TOKEN makes every read and change need `Authorization: Bearer <token>`; the dashboard
# asks for it once and keeps it for the tab. NETWATCH_READ_TOKEN only reads: Prometheus, wall
# displays and scripts can use it without the right to change anything, and when it is the only
# token set every change is refused. Use a different value for each.
# NETWATCH_TOKEN=change-me
# NETWATCH_READ_TOKEN=another-secret
EOF
  install -D -m 0640 -o root -g "$SERVICE_GROUP" "$env_tmp" "$ENV_FILE"
  rm -f "$env_tmp"
  say "created $ENV_FILE"
fi

# A HOST or PORT in that file is overridden by the unit, which would look like the setting being
# ignored rather than like the two sources disagreeing.
if grep -qE '^(HOST|PORT)=' "$ENV_FILE" 2>/dev/null; then
  printf 'install: warning: %s sets HOST or PORT, which the unit overrides — use sudo PORT=8081 ./install.sh to move the port\n' "$ENV_FILE" >&2
fi

# ProtectSystem=strict leaves the whole filesystem read-only except what the unit names, and the
# unit ships with only the app directory named there. CONFIG and JOURNAL can be moved out of that
# directory from the settings file, so a host that moved either would find the dashboard unable to
# save and the journal unable to write. Their directories are named in the unit here instead, each
# with a - so a path that does not exist yet still starts the service. Only a plain value is read:
# one this cannot resolve (it expands its own variables, say) is left to the service.
env_path() {
  local value
  value=$(sed -n "s/^$1=//p" "$ENV_FILE" 2>/dev/null | tail -1)
  case "$value" in
    *'$'*) value='' ;;
    \"*) value=${value#\"}; value=${value%\"} ;;
    \'*) value=${value#\'}; value=${value%\'} ;;
  esac
  printf '%s' "$value"
}
config_path=$(env_path CONFIG); config_path=${config_path:-$APP_DIR/network.json}
journal_path=$(env_path JOURNAL); journal_path=${journal_path:-$APP_DIR/netwatch.journal.json}
read_write_paths=$APP_DIR
for dir in "$(dirname -- "$config_path")" "$(dirname -- "$journal_path")"; do
  # Anything already inside the app directory is writable; anything unresolvable is skipped.
  case "$dir" in /*) ;; *) continue ;; esac
  case "$dir/" in "$APP_DIR"/*) continue ;; esac
  case " $read_write_paths " in *" $dir "*) continue ;; esac
  read_write_paths="$read_write_paths -$dir"
done
# ProtectHome hides /home from the service, so an install pointed there starts and then cannot
# read its own config. Say which path is the problem instead of letting it look like a bad config.
for path in "$APP_DIR" "$config_path" "$journal_path"; do
  case "$path" in
    /home/*)
      printf 'install: warning: %s is under /home, which the unit hides (ProtectHome=true) — move it outside before the service tries to read it\n' "$path" >&2
      ;;
  esac
done

# The unit ships as a working default on its own — the README tells people to copy it by hand —
# so the overrides above are applied to it here rather than living in it as placeholders: each
# value replaces the default already on its line, and a template that has lost that line fails
# the install instead of installing a unit pointed at a directory the app is not in.
say "rendering $UNIT_FILE"
unit_tmp=$(mktemp)
if ! APP_DIR="$APP_DIR" ENV_FILE="$ENV_FILE" SERVICE_USER="$SERVICE_USER" \
  SERVICE_GROUP="$SERVICE_GROUP" PORT="$PORT" READ_WRITE_PATHS="$read_write_paths" \
  "$NODE" -e '
    const fs = require("node:fs");
    let text = fs.readFileSync(0, "utf8");
    const lines = {
      User: process.env.SERVICE_USER,
      Group: process.env.SERVICE_GROUP,
      WorkingDirectory: process.env.APP_DIR,
      ReadWritePaths: process.env.READ_WRITE_PATHS,
      // The leading - keeps the unit valid when the file is absent, which is how a custom
      // ENV_FILE that has not been created yet behaves before this run writes it.
      EnvironmentFile: `-${process.env.ENV_FILE}`,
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

# What the service is running before the restart replaces it. Without this, an upgrade prints
# exactly the same banner as a fresh install and a downgrade is completely silent.
running=$(
  systemctl is-active --quiet netwatch.service 2>/dev/null \
    && PORT="$PORT" "$NODE" -e '
      fetch(`http://127.0.0.1:${process.env.PORT}/healthz`)
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
        .then((state) => process.stdout.write(String(state.version || "")))
        .catch(() => process.exit(1));
    ' 2>/dev/null
) || running=

systemctl daemon-reload
systemctl enable netwatch.service >/dev/null
systemctl restart netwatch.service
say "started netwatch.service"

# Started is not the same as serving: the unit has to be active and the API has to answer on
# the port the unit sets, so a port already held by something else cannot pass the check. The
# probe reads $PORT — the same value that was just rendered into the unit — so moving the
# service off 3000 does not turn a working install into "did not answer on port 3000".
for _ in $(seq 1 15); do
  # The fetch that proves the service answers also carries the version, so the banner reports
  # what is actually running rather than what was just copied over it.
  if serving=$(systemctl is-active --quiet netwatch.service 2>/dev/null \
    && PORT="$PORT" "$NODE" -e '
      fetch(`http://127.0.0.1:${process.env.PORT}/healthz`)
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`status ${res.status}`))))
        .then((state) => process.stdout.write(String(state.version || "unknown")))
        .catch(() => process.exit(1));
    ' 2>/dev/null); then
    printf '\nNetwatch is serving on http://127.0.0.1:%s\n\n' "$PORT"
    printf '  version  %s\n' "$serving"
    if differs "$running" "$serving"; then
      printf '  was      %s\n' "$running"
      direction=$(RUNNING="$running" SERVING="$serving" "$NODE" -e '
        const parse = (value) => String(value).split("-")[0].split(".").map(Number);
        const from = parse(process.env.RUNNING);
        const to = parse(process.env.SERVING);
        let result = 0;
        for (let i = 0; i < 3; i += 1) {
          const a = from[i] || 0;
          const b = to[i] || 0;
          if (a !== b) {
            result = a > b ? 1 : -1;
            break;
          }
        }
        process.stdout.write(result > 0 ? "downgrading" : "upgrading");
      ')
      if [ "$direction" = downgrading ]; then
        printf 'install: warning: %s was running %s — this checkout is %s\n' \
          "$UNIT_FILE" "$running" "$serving" >&2
      fi
    fi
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
