# The Linux CI environment. Every Linux build and test job runs in it, and ./scripts/ci docker runs
# the same parts locally. CI rebuilds it when this file changes and once a week for security updates.
FROM rust:1.90.0-slim-bookworm@sha256:64232e656c058f4468e8d024e990acff04f0fd5a5c0a88a574dc37773d7325c9 AS rust
FROM node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8 AS node

# Ubuntu 24.04 matches the glibc of the released Linux binaries.
FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09

RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl dbus-x11 desktop-file-utils file fonts-dejavu-core \
    fonts-liberation fonts-noto-color-emoji git jq libayatana-appindicator3-dev libgl1-mesa-dri \
    librsvg2-dev libssl-dev libwebkit2gtk-4.1-dev pkg-config procps python3 unzip xauth xvfb \
    xz-utils zstd \
  && rm -rf /var/lib/apt/lists/*

COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
ENV RUSTUP_HOME=/usr/local/rustup \
  CARGO_HOME=/usr/local/cargo \
  PATH=/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
  LANG=C.UTF-8
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
  && rustup component add clippy rustfmt

# Headless Chromium for the layout tests. A container has no user namespaces for its sandbox, and
# the tests only load local fixtures. WebKit's sandbox is off for the webview self test likewise.
RUN PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright npx -y playwright@1.66.1 install --with-deps chromium \
  && chrome=$(find /opt/ms-playwright -type f -name chrome -path '*chrome-linux*' | head -n 1) \
  && test -x "$chrome" \
  && printf '#!/bin/sh\nexec "%s" --no-sandbox "$@"\n' "$chrome" > /usr/local/bin/ci-chrome \
  && chmod 755 /usr/local/bin/ci-chrome \
  && rm -rf /var/lib/apt/lists/* /root/.npm
ENV CHROME_BIN=/usr/local/bin/ci-chrome \
  WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1

# The same user id as GitHub's runners, so a job can write its checkout. Tests of file
# permissions would also pass wrongly as root.
RUN useradd --uid 1001 --create-home ci \
  && mkdir /cache \
  && chown -R ci /cache /usr/local/cargo
USER 1001
