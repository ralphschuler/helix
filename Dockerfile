FROM node:22-alpine AS build

WORKDIR /app

RUN corepack enable

COPY . .

RUN yarn install --immutable \
  && yarn build \
  && yarn workspaces focus @helix/control-plane --production

FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps \
    PORT=3000 \
    HELIX_HOST=0.0.0.0

WORKDIR /app

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/control-plane/package.json ./apps/control-plane/package.json
COPY --from=build --chown=node:node /app/apps/control-plane/dist ./apps/control-plane/dist
COPY --from=build --chown=node:node /app/apps/control-plane/db/migrations ./apps/control-plane/db/migrations
COPY --from=build --chown=node:node /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build --chown=node:node /app/packages/contracts/dist ./packages/contracts/dist

USER node

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:3000/ready').then((response)=>{if(!response.ok)process.exit(1)}).catch(()=>process.exit(1))"

STOPSIGNAL SIGTERM

CMD ["node", "apps/control-plane/dist/server/node.js"]
