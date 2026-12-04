# A throwaway host for tests/systemd.test.sh: real systemd as PID 1, node, and the system ping.
# Everything netwatch installs itself — the user, the unit, /opt/netwatch — is left to install.sh,
# so what the test runs is what a host gets. The base is the one the app image builds on, so the
# Node line under test is the line the release ships.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# systemd itself, its D-Bus (systemctl talks to it over that), useradd/groupadd for the account
# install.sh makes, util-linux for nsenter (the sandbox is a mount namespace, so that is where it
# has to be asked), iputils-ping because the unit grants a capability to it, and procps for the
# /bin/kill the unit's ExecReload runs — every Debian and Ubuntu systemd host has it, and `systemctl
# reload` is broken without it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    dbus \
    iputils-ping \
    libcap2-bin \
    passwd \
    procps \
    systemd \
    util-linux \
  && rm -rf /var/lib/apt/lists/*

# systemd needs a few mount points of its own; the test mounts them as tmpfs, and the cgroup tree
# comes from the host. machine-id is made at boot, which is why /etc has to be writable here.
STOPSIGNAL SIGRTMIN+3

CMD ["/lib/systemd/systemd"]
