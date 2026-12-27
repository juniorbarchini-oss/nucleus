FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
RUN npm run build

FROM node:22-alpine
LABEL org.opencontainers.image.title="Nucleus" \
	org.opencontainers.image.description="A web console for OCI containers on Proxmox VE and Docker hosts" \
	org.opencontainers.image.source="https://github.com/juniorbarchini-oss/nucleus" \
	org.opencontainers.image.licenses="MIT"
ENV NODE_ENV=production DATA_DIR=/data PORT=8090
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund \
	&& rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* \
	&& install -d -o node -g node -m 700 /data
COPY server/*.js ./
COPY server/docker ./docker
COPY host /app/host
COPY dockerhost /app/dockerhost
COPY LICENSE THIRD_PARTY.md /app/
COPY --from=web /web/dist /app/web/dist
USER node
VOLUME /data
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null "http://127.0.0.1:$PORT/api/health"
CMD ["node", "index.js"]
