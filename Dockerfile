# The online hub (hub online setup builds and runs this on Google Cloud Run).
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY bin ./bin
COPY src ./src
COPY tools.json ./
ENV NODE_ENV=production HUB_CLOUD=1 HUB_GITHUB=defer
USER node
CMD ["node", "bin/hub.js", "serve"]
