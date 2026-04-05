# Build context must be the project root: docker build -f web/Dockerfile .
FROM node:20-alpine

WORKDIR /app

# Root-level files needed at runtime
COPY test-server.js ./test-server.js

# Web app dependencies
COPY web/package.json web/package-lock.json* ./web/
RUN cd web && npm install --omit=dev

# Web app source
COPY web/ ./web/

# test-sites dir (override with volume mount for persistence)
RUN mkdir -p /app/test-sites

WORKDIR /app/web

EXPOSE 4000

ENV NODE_ENV=production \
    PORT=4000 \
    OLLAMA_BASE=http://host.docker.internal:11434 \
    TEST_SITES_DIR=/app/test-sites

CMD ["node", "server.js"]
