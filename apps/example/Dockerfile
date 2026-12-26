FROM node:22-bookworm-slim AS deps

RUN corepack enable && corepack prepare pnpm@10.34.4 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/ui/package.json packages/ui/package.json
COPY apps/example/package.json apps/example/package.json
RUN pnpm install --frozen-lockfile --filter @exterior/example...

FROM deps AS build

ARG VITE_EXTERIOR_URL
ENV VITE_EXTERIOR_URL=$VITE_EXTERIOR_URL
COPY packages/sdk packages/sdk
COPY packages/ui packages/ui
COPY apps/example apps/example
RUN pnpm --filter @exterior/example... build

FROM nginx:1.27-alpine
COPY apps/example/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/example/dist /usr/share/nginx/html
EXPOSE 80
