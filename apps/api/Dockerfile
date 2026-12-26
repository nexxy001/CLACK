# Build from the repository root: docker build -f apps/api/Dockerfile .
FROM node:24-trixie-slim AS manifests
RUN npm install -g pnpm@10.12.1
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY packages/desktop-runtime/package.json packages/desktop-runtime/

# On its own, so that a code change does not install it again.
FROM manifests AS dependencies
RUN pnpm install --prod --frozen-lockfile --filter "@clack/api..."

FROM manifests AS build
RUN pnpm install --frozen-lockfile --filter "@clack/api..."
COPY apps/api apps/api
COPY packages/desktop-runtime packages/desktop-runtime
RUN pnpm --filter "@clack/api..." run build

FROM node:24-trixie-slim
WORKDIR /app
COPY --from=dependencies /repo ./
COPY --from=build /repo/apps/api/dist apps/api/dist
COPY --from=build /repo/packages/desktop-runtime/dist packages/desktop-runtime/dist
COPY apps/api/drizzle apps/api/drizzle
EXPOSE 8402
# Runs as root, because it needs the Docker socket. That is root on the host
# either way, so this image is for local use. See README.md for servers.
CMD ["node", "apps/api/dist/main.js"]
