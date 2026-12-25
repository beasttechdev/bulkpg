FROM node:22-alpine AS base
RUN corepack enable && corepack prepare pnpm@12.16.1 --activate
WORKDIR /app

FROM base AS build
ARG NEXT_PUBLIC_API_URL=https://gateway.example
ARG NEXT_PUBLIC_APP_BASE_URL=https://gateway.example
ARG NEXT_PUBLIC_APP_BRAND_NAME=PayOrch
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_APP_BASE_URL=$NEXT_PUBLIC_APP_BASE_URL
ENV NEXT_PUBLIC_APP_BRAND_NAME=$NEXT_PUBLIC_APP_BRAND_NAME

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @payorch/web...

COPY apps/web apps/web
RUN pnpm --filter @payorch/web build

FROM base AS runtime
ENV NODE_ENV=production
RUN addgroup -S payorch && adduser -S payorch -G payorch
COPY --from=build --chown=payorch:payorch /app /app
USER payorch
EXPOSE 3000
CMD ["pnpm", "--filter", "@payorch/web", "start"]
