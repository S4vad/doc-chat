FROM node:20-slim AS build
WORKDIR /app
COPY api/package*.json ./api/
RUN cd api && npm ci
COPY api/tsconfig.json ./api/
COPY api/src ./api/src
COPY api/test ./api/test
RUN cd api && npm run build

FROM node:20-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY api/package*.json ./api/
RUN cd api && npm ci --omit=dev
COPY --from=build /app/api/dist ./api/dist
COPY db/schema.sql ./db/schema.sql
EXPOSE 4000
CMD ["node", "api/dist/src/index.js"]
