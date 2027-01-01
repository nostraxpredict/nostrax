# A complete private copy of Nostrax in one image: web page, server and database. Start: docker compose up
# No key and no setting is needed. On the first start it makes its own accounts and its own copy of the contract on Stellar Testnet (scripts/local-start.ts).
FROM node:22-bookworm-slim AS page
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/app/package.json web/app/package-lock.json ./web/app/
RUN cd web/app && npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY web ./web
RUN npm run web

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends postgresql ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_OPTIONS=--max-old-space-size=700 MALLOC_ARENA_MAX=2 STATE_DIR=/state/nostrax
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src ./src
COPY scripts ./scripts
COPY deploy/local ./deploy/local
COPY --from=page /app/web/dist ./web/dist
RUN node scripts/server-build.mjs build scripts/local-start.ts
EXPOSE 8080
CMD ["sh", "deploy/local/start.sh"]
