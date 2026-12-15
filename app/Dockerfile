# Multi-stage build for the VPS target.
# Stage 1 installs (Astryx needs its CLI init, see below), stage 2 runs the app.

FROM node:22-alpine AS build
WORKDIR /app

# pnpm 11 exits non-zero when a dependency's build script is not approved; the
# Astryx/Workerd scripts are optional for the build, so keep installs going.
ENV PNPM_CONFIG_STRICT_DEP_BUILDS=false
RUN corepack enable

# TODO(astryx): after `pnpm install`, run `npx @astryxdesign/cli init` once if
# the generated Astryx setup files are not committed. It is idempotent and asks
# no questions; skipping it leaves the theme/styles unwired.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY src ./src
# Static assets (brand mark, apple-touch-icon, …) are copied by Vite from public/.
COPY public ./public
RUN pnpm build

FROM node:22-alpine AS runtime
WORKDIR /app

# Corepack reads packageManager from package.json (pinned to pnpm 11, matching
# pnpm-lock.yaml and the onlyBuiltDependencies settings in pnpm-workspace.yaml).
ENV NODE_ENV=production
ENV PNPM_CONFIG_STRICT_DEP_BUILDS=false
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

# dist/client (static) + dist/server (Node ESM) from the build stage.
COPY --from=build /app/dist ./dist

# Data volume for the SQLite store.
RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 3000 25 143 993 587 465
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# PORT is provided by the environment (docker-compose sets 3000).
CMD ["node", "dist/server/node.js"]
