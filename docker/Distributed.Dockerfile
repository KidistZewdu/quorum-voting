FROM node:24-bookworm-slim

WORKDIR /opt/quorum
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY src/ ./src/
COPY public/ ./public/
COPY scripts/ ./scripts/

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
