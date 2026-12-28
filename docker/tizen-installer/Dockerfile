# Stage 1: Build both production & demo Tizen staging directories with Node.js
FROM node:22-slim AS builder

WORKDIR /app
COPY package.json index.html icon.png largeIcon.png ./
COPY tizen ./tizen
COPY css ./css
COPY js ./js
COPY demo-assets ./demo-assets
COPY scripts/build-tizen.js ./scripts/build-tizen.js

RUN npm run build:tizen && npm run build:tizen:demo

# Stage 2: Headless Tizen Studio Web CLI + sdb installer (x86_64)
FROM ubuntu:22.04

ARG TIZEN_STUDIO_VERSION=5.5
ENV DEBIAN_FRONTEND=noninteractive
ENV TIZEN_HOME=/home/tizen/tizen-studio
ENV PATH="${TIZEN_HOME}/tools:${TIZEN_HOME}/tools/ide/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    cpio \
    curl \
    openjdk-11-jdk-headless \
    rpm2cpio \
    unzip \
    zip \
    && rm -rf /var/lib/apt/lists/* \
    && useradd -m -s /bin/bash tizen \
    && mkdir -p /opt/bluos /out \
    && chown -R tizen:tizen /opt/bluos /out

USER tizen
WORKDIR /home/tizen

# Install Tizen Studio Web CLI BEFORE copying app files so code edits reuse this cached layer
RUN curl -fSL "https://download.tizen.org/sdk/Installer/tizen-studio_${TIZEN_STUDIO_VERSION}/web-cli_Tizen_Studio_${TIZEN_STUDIO_VERSION}_ubuntu-64.bin" -o /tmp/web-cli.bin \
    && chmod +x /tmp/web-cli.bin \
    && /tmp/web-cli.bin --accept-license "${TIZEN_HOME}" \
    && rm -f /tmp/web-cli.bin

COPY --chown=tizen:tizen --from=builder /app/dist/tizen /opt/bluos/tizen
COPY --chown=tizen:tizen --from=builder /app/dist/tizen-demo /opt/bluos/tizen-demo
COPY docker/tizen-installer/entrypoint.sh /usr/local/bin/entrypoint.sh
USER root
RUN chmod +x /usr/local/bin/entrypoint.sh
USER tizen

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
