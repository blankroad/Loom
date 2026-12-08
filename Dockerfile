FROM node:24-bookworm-slim AS node

FROM ubuntu:24.04 AS platform
COPY --from=node /usr/local/ /usr/local/
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates g++ libudev-dev make openssh-client openssh-server openssl python3 \
    && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /run/sshd \
    && useradd -m -s /bin/bash -p "$(openssl passwd -6 "$(openssl rand -hex 16)")" loomfixture
WORKDIR /loom

FROM platform AS dependencies
COPY package.json package-lock.json ./
RUN npm ci

FROM dependencies AS verification
COPY . .
ENV LOOM_LINUX_FIXTURES=1
CMD ["sh", "-c", "npm test && node --test test/platform.integration.mjs"]
