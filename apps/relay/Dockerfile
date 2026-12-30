FROM node:22-bookworm-slim AS builder

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable && corepack prepare pnpm@10.34.4 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY apps/relay/package.json apps/relay/package.json

RUN pnpm install --frozen-lockfile --filter @exterior/relay...

COPY packages/sdk packages/sdk
COPY packages/ui packages/ui
COPY apps/relay apps/relay

RUN pnpm --filter @exterior/relay... build
RUN pnpm --filter @exterior/relay --prod deploy /deploy

FROM node:22-bookworm-slim AS runtime

WORKDIR /app
COPY --from=builder --chown=node:node /deploy ./
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'8787')+'/health').then((response)=>process.exit(response.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]
