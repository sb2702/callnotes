# Build from the repo root: docker build -f server/Dockerfile .
FROM oven/bun:1.3-slim
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates zip && rm -rf /var/lib/apt/lists/*
ARG LITESTREAM_VERSION=0.3.13
ADD https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-${TARGETARCH}.tar.gz /tmp/litestream.tar.gz
RUN tar -C /usr/local/bin -xzf /tmp/litestream.tar.gz && rm /tmp/litestream.tar.gz
WORKDIR /app
COPY server/package.json server/bun.lock ./
RUN bun install --production --frozen-lockfile
COPY server/src ./src
COPY server/litestream.yml server/entrypoint.sh ./
COPY web /web
COPY extension /extension
ENV DATA_DIR=/data PORT=8080 WEB_DIR=/web EXTENSION_DIR=/extension
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["./entrypoint.sh"]
