FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json yarn.lock .yarnrc.yml ./
RUN yarn install --immutable
COPY tsconfig.json tsconfig.prod.json ./
COPY src/ ./src/
COPY tools/copy-files.mjs ./tools/
RUN yarn exec tsc -p tsconfig.prod.json && yarn copy-assets && yarn workspaces focus --production

FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production API_SQLITE_HOME=/data API_KEYS_DIR=/keys SERVER_PORT=8084
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY config/selfhost.json ./config/
COPY reports/ ./reports/
COPY tools/selfhost/start.mjs tools/selfhost/storage.mjs tools/selfhost/owner.mjs tools/selfhost/grant-admin.mjs ./tools/selfhost/
COPY tools/shared-trial/directory-v1.json tools/shared-trial/tenants-v1.json tools/shared-trial/schema.mjs tools/shared-trial/language.mjs tools/shared-trial/reader.mjs ./tools/shared-trial/
COPY deploy/demo-directory/service.mjs deploy/demo-directory/gateway.mjs ./deploy/demo-directory/
COPY src/shared/infrastructure/demo/sqliteSql.ts ./src/shared/infrastructure/demo/
COPY deploy/church-store/automatic.cjs deploy/church-store/lifecycle.cjs deploy/church-store/s3-backup.cjs deploy/church-store/store.cjs ./deploy/church-store/
RUN install -d -o node -g node -m 0700 /data /keys /app/content
USER node
EXPOSE 8084
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:8084/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "tools/selfhost/start.mjs"]
