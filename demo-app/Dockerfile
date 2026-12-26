# Node 24: the OpenTelemetry SDK (sdk-node 0.303) requires Node >= 22.15.
FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

ENV PORT=3000
EXPOSE 3000

CMD ["npm", "start"]
