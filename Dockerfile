ARG NODE_IMAGE=node:26.15.1-trixie-slim
ARG GO_IMAGE=golang:1.27.5-trixie

FROM ${NODE_IMAGE} AS base
WORKDIR /app
COPY package.json ./
RUN npm install --global --allow-scripts=pnpm "$(node -p "require('./package.json').packageManager")" \
    && pnpm --version

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
COPY web ./web
RUN pnpm run build && pnpm prune --prod

FROM ${NODE_IMAGE} AS typescript
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV DB_PATH=/app/data/gateway.db

RUN mkdir -p /app/data && chown -R node:node /app
USER node

COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=10s \
    CMD node -e "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]

FROM deps AS go-web
COPY web ./web
RUN pnpm run build:web \
    && find dist/admin-ui -type f \( -name '*.html' -o -name '*.js' -o -name '*.css' -o -name '*.svg' \) \
        -size +1023c -exec gzip -kn {} +

FROM ${GO_IMAGE} AS go-build
WORKDIR /src
COPY go-gateway/go.mod go-gateway/go.sum ./
RUN go mod download
COPY go-gateway/*.go go-gateway/schema.sql ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/bot-gateway .

FROM debian:trixie-slim AS go
WORKDIR /app
ENV HOST=0.0.0.0 PORT=8787 DB_PATH=/app/data/gateway.db
RUN mkdir -p /app/data && chown 1000:1000 /app/data
COPY --from=go-build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=go-build /out/bot-gateway /app/bot-gateway
COPY --from=go-web /app/dist/admin-ui /app/dist/admin-ui
USER 1000:1000
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --retries=5 --start-period=10s CMD ["/app/bot-gateway", "healthcheck"]
CMD ["/app/bot-gateway"]
