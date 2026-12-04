# Production image for the Roehampton Homes buyer-lead platform.
# NOTE: written for deployment; it could not be built in the development
# environment (Docker was not installed). Build and test it before going live:
#   docker build -t roehampton-platform .
#   docker run --env-file .env -p 3000:3000 -v rh-data:/app/data -v rh-backups:/app/backups roehampton-platform

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npx tsc -p tsconfig.build.json

FROM node:24-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DB_FILE=/app/data/roehampton.db \
    BACKUP_DIR=/app/backups
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY public ./public
COPY evals ./evals
RUN mkdir -p /app/data /app/backups && chown -R node:node /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
