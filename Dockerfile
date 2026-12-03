FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && npm cache clean --force \
    && install -d -m 0700 -o node -g node /data
COPY src/ ./src/

USER node
# The service writes this file only after repeated Deye login failures or unreachable plugs.
HEALTHCHECK --interval=1m --timeout=5s --retries=1 CMD ! cat /tmp/deye-ecoflow-plug-orchestrator-unhealthy 2>/dev/null
CMD ["node", "src/deye-ecoflow-plug-orchestrator.ts"]
