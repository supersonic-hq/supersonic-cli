# syntax=docker/dockerfile:1.7
# Real-host verification environment for Supersonic plugins (Herdr, Orca, Rex) and CLI.
# Supports both linux/amd64 and linux/arm64 with pinned upstream binaries and SHA-256 checks.

FROM ubuntu:24.04

ARG TARGETARCH

# Pinned runtimes (aligned with .tool-versions)
ARG BUN_VERSION=1.4.5
ARG BUN_SHA256_AMD64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
ARG BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84

ARG NODE_VERSION=26.13.1
ARG NODE_SHA256_AMD64=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
ARG NODE_SHA256_ARM64=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd

# Pinned Herdr binaries (https://releases.herdr.dev/{app,core}/latest.json checked 20 Dec 2026)
ARG HERDR_APP_VERSION=0.1.21
ARG HERDR_APP_SHA256_AMD64=bcd5055b2309268cdd9e7fa4b6ddfa3e3abc5c6ffb133dcbe61cea44a4a51d35
ARG HERDR_APP_SHA256_ARM64=cf5f607729cbd2a67142ceeadfb0806cef07c7367e4e87dc3800e53efb8bbfa2

ARG HERDR_CORE_VERSION=0.1.23
ARG HERDR_CORE_SHA256_AMD64=c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d
ARG HERDR_CORE_SHA256_ARM64=7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d

# Pinned Orca server/CLI release (https://github.com/stablyai/orca/releases/tag/v1.4.316)
ARG ORCA_VERSION=1.4.316
ARG ORCA_SERVER_SHA256_AMD64=f78927d4d2a484f7747e6ccf1ddae3c682527e6c8d2ce56a5156a6b52eba9d19
ARG ORCA_SERVER_SHA256_ARM64=49c41e645df3fe0739edb4d42ff09af5e144aa768ebffc445c1cbb4fb956861a

# Pinned Rex release (https://blob.superlogical.com/api/releases/rex/preview checked 20 Dec 2026)
ARG REX_CHANNEL=preview
ARG REX_COMMIT=02a71f8d80f447056db11c4e078819b9c95f2077
ARG REX_SHA256_AMD64=566f91b0a4df16b4aa18182b904eccf54e53e27cb0e6c07e1a4f8b0be03d32ea
ARG REX_SHA256_ARM64=3b70fecf8d877eed770e8dc98545da1bf936100b8b492e7952281cf84a1eabf3

# Pinned LuaLS (aligned with .github/workflows/ci.yml)
ARG LUALS_VERSION=3.13.5
ARG LUALS_SHA256_AMD64=5d4316291b8c79b145002318fbb7cc294a327c314e2711e590609b178478eb59
ARG LUALS_SHA256_ARM64=ae3a05a1c6746e3ce9f29a9abd4e10b8a450c72ece53612343f4ac5fd11c6046

ENV DEBIAN_FRONTEND=noninteractive

# Layer 1: System dependencies, headless GPUI/Vulkan (Xvfb + Mesa Lavapipe), Lua, Python JSON Schema
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    gzip \
    jq \
    libasound2t64 \
    libatomic1 \
    libfontconfig1 \
    libvulkan1 \
    libwayland-client0 \
    libxcb-render0 \
    libxcb-shape0 \
    libxcb-xfixes0 \
    libxcb-xkb1 \
    libxcb1 \
    libxkbcommon-x11-0 \
    libxkbcommon0 \
    lua-check \
    lua5.4 \
    mesa-vulkan-drivers \
    procps \
    python3 \
    python3-jsonschema \
    tar \
    unzip \
    xauth \
    xvfb \
    xz-utils \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /etc/supersonic-verify \
  && LVP_ICD="$(find /usr/share/vulkan/icd.d -maxdepth 1 -name 'lvp_icd*.json' | head -n 1)" \
  && test -n "${LVP_ICD}" \
  && ln -sfn "${LVP_ICD}" /etc/supersonic-verify/lvp_icd.json

# Layer 2: Pinned Bun and Node.js runtimes
RUN set -eu; \
  ARCH="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${ARCH}" in \
    amd64) \
      BUN_ARCH="x64"; BUN_SHA="${BUN_SHA256_AMD64}"; \
      NODE_ARCH="x64"; NODE_SHA="${NODE_SHA256_AMD64}"; \
      ;; \
    arm64) \
      BUN_ARCH="aarch64"; BUN_SHA="${BUN_SHA256_ARM64}"; \
      NODE_ARCH="arm64"; NODE_SHA="${NODE_SHA256_ARM64}"; \
      ;; \
    *) echo "Unsupported TARGETARCH: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/bun-linux-${BUN_ARCH}.zip" -o /tmp/bun.zip; \
  echo "${BUN_SHA}  /tmp/bun.zip" | sha256sum -c -; \
  unzip -q /tmp/bun.zip -d /tmp/bun; \
  install -m 0755 "/tmp/bun/bun-linux-${BUN_ARCH}/bun" /usr/local/bin/bun; \
  ln -sfn /usr/local/bin/bun /usr/local/bin/bunx; \
  rm -rf /tmp/bun /tmp/bun.zip; \
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" -o /tmp/node.tar.xz; \
  echo "${NODE_SHA}  /tmp/node.tar.xz" | sha256sum -c -; \
  mkdir -p /opt/node; \
  tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1; \
  ln -sfn /opt/node/bin/node /usr/local/bin/node; \
  ln -sfn /opt/node/bin/npm /usr/local/bin/npm; \
  ln -sfn /opt/node/bin/npx /usr/local/bin/npx; \
  rm -f /tmp/node.tar.xz

# Layer 3: Pinned Herdr (herdr-app + herdr-core / hc)
RUN set -eu; \
  ARCH="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${ARCH}" in \
    amd64) \
      HERDR_ARCH="x86_64"; \
      APP_SHA="${HERDR_APP_SHA256_AMD64}"; \
      CORE_SHA="${HERDR_CORE_SHA256_AMD64}"; \
      ;; \
    arm64) \
      HERDR_ARCH="aarch64"; \
      APP_SHA="${HERDR_APP_SHA256_ARM64}"; \
      CORE_SHA="${HERDR_CORE_SHA256_ARM64}"; \
      ;; \
    *) echo "Unsupported TARGETARCH: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  mkdir -p /opt/herdr; \
  curl -fsSL "https://releases.herdr.dev/app/${HERDR_APP_VERSION}/herdr-app-linux-${HERDR_ARCH}.tar.gz" -o /tmp/herdr-app.tar.gz; \
  echo "${APP_SHA}  /tmp/herdr-app.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/herdr-app.tar.gz -C /opt/herdr; \
  curl -fsSL "https://releases.herdr.dev/core/${HERDR_CORE_VERSION}/herdr-core-linux-${HERDR_ARCH}.tar.gz" -o /tmp/herdr-core.tar.gz; \
  echo "${CORE_SHA}  /tmp/herdr-core.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/herdr-core.tar.gz -C /opt/herdr; \
  ln -sfn /opt/herdr/herdr-app/herdr-app /usr/local/bin/herdr-app; \
  ln -sfn /opt/herdr/herdr-core /usr/local/bin/herdr-core; \
  ln -sfn /opt/herdr/herdr-core /usr/local/bin/hc; \
  rm -f /tmp/herdr-app.tar.gz /tmp/herdr-core.tar.gz

# Layer 4: Pinned Orca (orca-server + orca-ide / orca CLI)
RUN set -eu; \
  ARCH="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${ARCH}" in \
    amd64) ORCA_ARCH="x64"; ORCA_SHA="${ORCA_SERVER_SHA256_AMD64}" ;; \
    arm64) ORCA_ARCH="arm64"; ORCA_SHA="${ORCA_SERVER_SHA256_ARM64}" ;; \
    *) echo "Unsupported TARGETARCH: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  mkdir -p /opt/orca; \
  curl -fsSL "https://github.com/stablyai/orca/releases/download/v${ORCA_VERSION}/orca-server-linux-${ORCA_ARCH}.tar.gz" -o /tmp/orca-server.tar.gz; \
  echo "${ORCA_SHA}  /tmp/orca-server.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/orca-server.tar.gz -C /opt/orca --strip-components=1; \
  ln -sfn /opt/orca/bin/orca-ide /usr/local/bin/orca-ide; \
  ln -sfn /opt/orca/bin/orca-ide /usr/local/bin/orca; \
  rm -f /tmp/orca-server.tar.gz

# Layer 5: Pinned Rex and lua-language-server
RUN set -eu; \
  ARCH="${TARGETARCH:-$(dpkg --print-architecture)}"; \
  case "${ARCH}" in \
    amd64) \
      REX_ARCH="amd64"; REX_SHA="${REX_SHA256_AMD64}"; \
      LUALS_ARCH="x64"; LUALS_SHA="${LUALS_SHA256_AMD64}"; \
      ;; \
    arm64) \
      REX_ARCH="arm64"; REX_SHA="${REX_SHA256_ARM64}"; \
      LUALS_ARCH="arm64"; LUALS_SHA="${LUALS_SHA256_ARM64}"; \
      ;; \
    *) echo "Unsupported TARGETARCH: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  mkdir -p /opt/rex /opt/luals; \
  curl -fsSL "https://blob.superlogical.com/download/rex/${REX_CHANNEL}/${REX_COMMIT}/rex-linux-${REX_ARCH}.tar.gz" -o /tmp/rex.tar.gz; \
  echo "${REX_SHA}  /tmp/rex.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/rex.tar.gz -C /opt/rex; \
  chmod 0755 /opt/rex/rex; \
  ln -sfn /opt/rex/rex /usr/local/bin/rex; \
  ln -sfn /opt/rex/rex /usr/local/bin/rex-open; \
  curl -fsSL "https://github.com/LuaLS/lua-language-server/releases/download/${LUALS_VERSION}/lua-language-server-${LUALS_VERSION}-linux-${LUALS_ARCH}.tar.gz" -o /tmp/luals.tar.gz; \
  echo "${LUALS_SHA}  /tmp/luals.tar.gz" | sha256sum -c -; \
  tar -xzf /tmp/luals.tar.gz -C /opt/luals; \
  ln -sfn /opt/luals/bin/lua-language-server /usr/local/bin/lua-language-server; \
  rm -f /tmp/rex.tar.gz /tmp/luals.tar.gz

# Non-root user for clean XDG / daemon execution inside the container
RUN useradd -m -s /bin/bash verifier \
  && mkdir -p /cache/bun \
  && chown -R verifier:verifier /cache/bun

ENV PATH="/usr/local/bin:/usr/bin:/bin"
ENV VK_DRIVER_FILES="/etc/supersonic-verify/lvp_icd.json"
ENV MESA_LOADER_DRIVER_OVERRIDE="zink"
ENV LIBGL_ALWAYS_SOFTWARE="1"

USER verifier
WORKDIR /workspace
