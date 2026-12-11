FROM node:24-bookworm-slim

WORKDIR /opt/quorum
ENV NODE_ENV=production
RUN install -d -m 0700 -o node -g node /var/lib/quorum

COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

USER node
EXPOSE 3000
CMD ["node", "src/server.js"]
