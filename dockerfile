FROM node:22-alpine
WORKDIR /app
COPY server/package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server/src ./src
COPY server/sql ./sql
COPY server/web ./web
ENV PORT=3000
EXPOSE 3000
CMD ["npm", "start"]
