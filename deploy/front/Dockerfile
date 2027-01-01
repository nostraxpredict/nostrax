# The page server (src/front): the web page plus a pass-through to the trading server. Plain Node, no packages, no keys, no disk: a new version is ready in seconds and replaces the old one without a gap.
FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production WEB_DIR=/app/web
COPY front.mjs ./
COPY web ./web
USER node
CMD ["node","front.mjs"]
