FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da

ENV NODE_ENV=production
WORKDIR /opt/meshcentral

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY agent-modules/message-box.js node_modules/meshcentral/agents/modules_meshcore/message-box.js
COPY agent-modules/message-box.js node_modules/meshcentral/agents/modules_meshcore_min/message-box.min.js
RUN touch node_modules/meshcentral/agents/modules_meshcore/message-box.js node_modules/meshcentral/agents/modules_meshcore_min/message-box.min.js

COPY signed-gate.js patch-meshcentral.js ./
RUN node patch-meshcentral.js node_modules/meshcentral && rm patch-meshcentral.js signed-gate.js

COPY start.sh accounts.sh bootstrap.js render-config.js ./

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 4430
STOPSIGNAL SIGINT
ENTRYPOINT ["sh", "/opt/meshcentral/start.sh"]
