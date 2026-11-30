# syntax=docker/dockerfile:1

# ---- dependencies --------------------------------------------------------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# ---- runtime -------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=3033 \
    HOME=/home/appuser \
    CONFIG_DIR=/etc/cloudflared \
    CREDENTIALS_DIR=/home/appuser/.cloudflared \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

# cloudflared CLI (create/list/route/delete); tunnels themselves run in their own containers.
COPY --from=cloudflare/cloudflared:2026.11.2 /usr/local/bin/cloudflared /usr/local/bin/cloudflared
# node:22-bookworm-slim has no CA store; without it every cloudflared API call
# fails with "x509: certificate signed by unknown authority".
COPY --from=cloudflare/cloudflared:2026.11.2 /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt

# Non-root user: the image's `node` user (uid/gid 1000). HOME=/home/appuser keeps
# the credentials path identical to v1 (volume mounted at /home/appuser/.cloudflared).
RUN mkdir -p /home/appuser/.cloudflared /etc/cloudflared \
 && chown -R node:node /home/appuser /etc/cloudflared \
 && chmod 700 /home/appuser/.cloudflared

WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node views ./views
COPY --chown=node:node public ./public

USER node
EXPOSE 3033

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3033)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "src/server.js"]
