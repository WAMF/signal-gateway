# An example image: signal-cli, the bridge proxy and the gateway, with no app code. It is not published. Build your own image
# from it, or run the `signal-gateway` command of @wamf/signal-gateway on a host that has signal-cli.
# An app image copies its built adapter module to /app/adapter/index.js. Build from the repo root:
#   docker build -f runtime/Dockerfile -t signal-gateway:local .
# The image holds signal-cli (GPL-3.0). If you distribute an image, follow its licence.

ARG BUN_IMAGE=oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4

FROM ${BUN_IMAGE} AS build
WORKDIR /src
COPY package.json bun.lock tsconfig.base.json ./
# The root lockfile references the typedoc patch; `bun install` applies it.
COPY patches/ patches/
COPY packages/signal-cli-client/package.json packages/signal-cli-client/
COPY packages/signal-gateway/package.json packages/signal-gateway/
RUN bun install --frozen-lockfile
COPY packages/signal-cli-client/tsconfig.json packages/signal-cli-client/tsconfig.build.json packages/signal-cli-client/
COPY packages/signal-gateway/tsconfig.json packages/signal-gateway/tsconfig.build.json packages/signal-gateway/
COPY packages/signal-cli-client/src packages/signal-cli-client/src
COPY packages/signal-gateway/src packages/signal-gateway/src
# The package build makes the `signal-gateway` command in packages/signal-gateway/dist/bin: one bundle per entry point,
# with both packages and zod inside. The image uses the same build as the package `bin`.
RUN bun run build

FROM ${BUN_IMAGE} AS signal-cli
# signal-cli 0.14.8 is the version the field mapping in @wamf/signal-cli-client was written against. The native build needs
# no JVM, so a cell uses less memory. Change the version and the checksum together.
ARG SIGNAL_CLI_VERSION=0.14.8
ARG SIGNAL_CLI_SHA256=36569af20c709e0c5e6e677b74f50f147b21f3740620b8a7affde70f6027f82a
ADD https://github.com/AsamK/signal-cli/releases/download/v${SIGNAL_CLI_VERSION}/signal-cli-${SIGNAL_CLI_VERSION}-Linux-native.tar.gz \
  /tmp/signal-cli.tar.gz
RUN echo "${SIGNAL_CLI_SHA256}  /tmp/signal-cli.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/signal-cli/bin \
  && tar -xzf /tmp/signal-cli.tar.gz -C /opt/signal-cli/bin signal-cli \
  && chmod 0755 /opt/signal-cli/bin/signal-cli \
  && /opt/signal-cli/bin/signal-cli --version

FROM ${BUN_IMAGE}
ARG VERSION=0.0.0-dev
LABEL org.opencontainers.image.source="https://github.com/WAMF/signal-gateway" \
  org.opencontainers.image.title="signal-gateway-example" \
  org.opencontainers.image.description="Example image: signal-cli, bridge proxy and gateway. One cell per process." \
  org.opencontainers.image.version="${VERSION}" \
  org.opencontainers.image.licenses="MIT AND GPL-3.0-only"
COPY --from=signal-cli /opt/signal-cli /opt/signal-cli
COPY --from=build /src/packages/signal-gateway/dist/bin /app/runtime
COPY runtime/start.sh /app/runtime/start.sh
RUN chmod 0755 /app/runtime/start.sh && mkdir -p /app/adapter /data && chown bun:bun /data
# The default start: ONE cell. An app that runs more than one cell starts /app/runtime/start.sh once per cell with its own
# CELL_ID, CELL_DATA_DIR, CELL_BRIDGE_PORT and CELL_PROXY_PORT.
ENV CELL_ID=default \
  CELL_DATA_DIR=/data/cells/default \
  CELL_BRIDGE_PORT=8081 \
  CELL_PROXY_PORT=8080 \
  ADAPTER_MODULE=/app/adapter/index.js \
  SIGNAL_CLI_BIN=/opt/signal-cli/bin/signal-cli
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 CMD ["bun", "/app/runtime/healthcheck.js"]
# No EXPOSE: the gateway has no inbound route; the bridge and the proxy listen on loopback only.
ENTRYPOINT ["/app/runtime/start.sh"]
