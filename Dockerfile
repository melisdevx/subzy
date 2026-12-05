# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS production-dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 CLOUD0301_STORE_PATH=/app/data/cloud0301-orders.json JZ_GOOGLE_STORE_PATH=/app/data/jz-google-operations.json
WORKDIR /app
RUN install -d -m 0700 -o node -g node /app/data
COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/server ./server
COPY --from=build --chown=node:node /app/src/lib/jzGoogleTypes.ts ./src/lib/jzGoogleTypes.ts
COPY --from=build --chown=node:node /app/src/lib/partnerContract.ts ./src/lib/partnerContract.ts
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD node -e "if (!['/app/dist/index.html', '/app/dist/tutorial/index.html'].every(p => require('node:fs').existsSync(p))) process.exit(1); fetch('http://127.0.0.1:' + process.env.PORT + '/api/config', {signal: AbortSignal.timeout(4000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "--import", "tsx", "server/index.ts"]
