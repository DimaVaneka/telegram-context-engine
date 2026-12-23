FROM node:24-alpine
RUN npm install -g langfuse-lite@0.1.1
WORKDIR /data
RUN chown node:node /data
USER node
ENV TELEMETRY_ENABLED=false
CMD ["langfuse-lite", "serve", "--host", "0.0.0.0", "--port", "3000"]
