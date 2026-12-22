FROM node:24-bookworm-slim AS build
WORKDIR /srv
COPY package*.json tsconfig.json ./
COPY apps apps
COPY packages packages
COPY tests tests
RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /srv
RUN apt-get update && apt-get install -y --no-install-recommends \
    git ca-certificates slurm-client procps poppler-utils librsvg2-bin ffmpeg \
    python3 libseccomp2 util-linux bubblewrap libreoffice-writer libreoffice-impress libreoffice-calc \
    fonts-noto-cjk fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /srv/package*.json /srv/tsconfig.json ./
COPY --from=build /srv/node_modules node_modules
COPY --from=build /srv/packages packages
COPY --from=build /srv/apps/server apps/server
COPY --from=build /srv/apps/connector/dist apps/connector/dist
COPY --from=build /srv/apps/web/dist apps/web/dist
COPY db db
COPY scripts/container.mjs scripts/container.mjs
EXPOSE 3000
CMD ["node","--import","tsx","scripts/container.mjs"]
