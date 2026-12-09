FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
COPY prisma/schema.prisma prisma/schema.prisma
RUN npm ci --no-audit && npm run db:generate
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node prisma ./prisma
COPY --chown=node:node docs/openapi.yaml ./docs/openapi.yaml
USER node
EXPOSE 3000
CMD ["npm", "start"]
