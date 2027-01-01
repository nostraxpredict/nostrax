# The BTC-vs-SOL beta (Testnet). No secrets in the image: settings and keys arrive as Railway variables.
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=700 MALLOC_ARENA_MAX=2
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY src ./src
COPY scripts ./scripts
COPY web ./web
# translated in advance: a restart is about four seconds shorter
RUN node scripts/server-build.mjs build src/beta/main.ts
CMD ["sh","-c","exec node ${ENTRY:+--import tsx} ${ENTRY:-build/main.js}"]
