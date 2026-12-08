# ROAM runs TypeScript directly with Node's built-in type stripping (Node >= 22.18).
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY tours ./tours
USER node
EXPOSE 8080
CMD ["node", "src/index.ts"]
