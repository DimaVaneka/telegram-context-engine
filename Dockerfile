FROM node:24-alpine
RUN apk add --no-cache font-dejavu
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN mkdir -p /app/data && chown node:node /app/data
USER node
CMD ["npm", "start"]
