# One image for every Node process (services, workers, simulators, gateway, runner).
# Each compose service just runs a different entry file from it.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM deps AS build
COPY tsconfig.json ./
COPY src src
COPY scripts scripts
RUN npx tsc -p tsconfig.json

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PH_ROOT=/app WEB_DIST=/app/web/dist
COPY --from=deps /app/node_modules node_modules
COPY package.json package-lock.json tsconfig.json vitest.config.ts ./
COPY --from=build /app/dist dist
COPY src src
COPY tests tests
COPY drizzle drizzle
COPY --from=web /web/dist web/dist
# Non-root user
RUN addgroup -S ph && adduser -S ph -G ph && mkdir -p reports && chown -R ph:ph /app/reports
USER ph
CMD ["node", "dist/src/gateway/main.js"]
