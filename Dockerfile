# Pinned by digest as well as tag: a version tag has to keep building the same image after it is
# cut, and a floating base would quietly change what netwatch:1.1.8 means. Dependabot bumps it.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# The ping check shells out to the system ping, which node:slim does not ship. The server
# runs unprivileged, so cap_net_raw goes on the ping binary instead of on the container root.
RUN apt-get update \
  && apt-get install -y --no-install-recommends iputils-ping libcap2-bin \
  && rm -rf /var/lib/apt/lists/* \
  && setcap cap_net_raw+ep "$(command -v ping)"

WORKDIR /app

COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public

# Config and journal live together in one volume, not beside the code: mounting a volume over
# /app would hide the application, and a container recreated without one would come back on the
# demo config with no history. Seeded from the image on first run, then left alone.
COPY network.json /data/network.json
ENV CONFIG=/data/network.json \
    JOURNAL=/data/netwatch.journal.json

# The journal is written beside the config, so both directories have to belong to the user the
# server runs as.
RUN chown -R node:node /app /data
VOLUME /data

USER node

EXPOSE 3000

# The probe is /healthz rather than /api/state: a token locks the state endpoint, and the
# container still has to be able to say it is alive without one.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
