FROM node:22-bookworm-slim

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
COPY network.json ./

# The journal is written beside the config, so the app directory has to belong to the user
# the server runs as.
RUN chown -R node:node /app

USER node

EXPOSE 3000

# The dashboard is the health check: if state stops answering, the container is not serving.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/state').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]
