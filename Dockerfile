# Build the static site with Eleventy, then serve dist/ with the tiny Node server.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/dist ./dist
COPY server.js quote-api.js package.json ./
# quote-api.js reads service names and service areas from the site data.
COPY src/_data/site.json ./src/_data/site.json
EXPOSE 3000
CMD ["node", "server.js"]
