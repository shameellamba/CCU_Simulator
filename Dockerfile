FROM node:22-alpine

WORKDIR /app

COPY package.json server.mjs ccu_simulator.html ./

ENV HOST=0.0.0.0
ENV PORT=8000

USER node
EXPOSE 8000

CMD ["node", "server.mjs"]
