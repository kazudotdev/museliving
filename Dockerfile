FROM node:22-slim

WORKDIR /app
COPY package.json ./
COPY src ./src

ENV PORT=8787 \
    DB_PATH=/data/museliving.db
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
EXPOSE 8787

USER node
CMD ["node", "src/node.ts"]
