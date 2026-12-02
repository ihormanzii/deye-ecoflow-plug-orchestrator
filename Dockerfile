FROM node:24-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && install -d -m 0700 -o node -g node /data
COPY src/ ./src/

USER node
CMD ["node", "src/deye-ecoflow-plug-orchestrator.js"]
