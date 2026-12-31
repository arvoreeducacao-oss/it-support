FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS panel

RUN npm install -g pnpm@10.28.0 --no-audit --no-fund && npm cache clean --force

WORKDIR /app/panel
COPY panel/package.json panel/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --config.store-dir=/tmp/pnpm-store
COPY panel/ ./
RUN pnpm build

FROM public.ecr.aws/docker/library/node:22-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da

ENV NODE_ENV=production
RUN npm install -g pnpm@10.28.0 --no-audit --no-fund && npm cache clean --force

WORKDIR /app/agent
COPY agent/package.json agent/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod --config.store-dir=/tmp/pnpm-store && rm -rf /tmp/pnpm-store

COPY agent/ ./
COPY --from=panel /app/panel/dist ../panel/dist

RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8080
CMD ["node_modules/.bin/tsx", "src/main.ts"]
