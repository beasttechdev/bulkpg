FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@12.16.1 --activate
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @payorch/api...

COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY apps/api apps/api
RUN pnpm --filter @payorch/db generate \
  && pnpm --filter @payorch/contracts build \
  && pnpm --filter @payorch/db build \
  && pnpm --filter @payorch/api build

FROM base AS runtime
ENV NODE_ENV=production
ENV ALLOW_MOCK_PROVIDER=false
RUN addgroup -S payorch && adduser -S payorch -G payorch
COPY --from=build --chown=payorch:payorch /app /app
USER payorch
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:4000/api/health || exit 1
CMD ["node", "apps/api/dist/main.js"]
