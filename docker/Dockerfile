FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci && mkdir -p /var/lib/qa-workbench && chown node:node /var/lib/qa-workbench
COPY src/ src/
COPY qa.targets.example.yaml ./
RUN npm run build && npm prune --omit=dev
USER node
EXPOSE 43286
ENTRYPOINT ["node", "src/server/index.mjs", "server"]
