# ADR 0071 sections 5 and 6. One Chromium image for file previews and offline and online sessions.
# docker build --file deploy/engine/browser.Dockerfile --tag agent-core-browser:local .
# Debian, DejaVu and Chromium (BSD-3-Clause plus third-party notices) ship notices under /usr/share/doc.
# Node (MIT) ships its licence alongside them. Under node_modules, @mastra/agent-browser, @mastra/core
# and playwright-core use Apache-2.0, and zod uses MIT.
FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS dependencies
WORKDIR /opt/agent-browser
COPY deploy/engine/browser-session/package*.json ./
RUN npm ci --engine-strict --ignore-scripts --omit=dev --no-fund --no-audit

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update \
  && apt-get install --yes --no-install-recommends chromium fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
COPY --from=dependencies /usr/local/LICENSE /usr/share/doc/node/LICENSE
WORKDIR /opt/agent-browser
COPY --from=dependencies /opt/agent-browser/node_modules ./node_modules
COPY service/sandbox-runner/protocol.ts service/sandbox-runner/browser-protocol.ts service/sandbox-runner/
COPY service/workspace/egress-policy.ts service/workspace/
COPY deploy/engine/browser-session/drive.mjs deploy/engine/browser-session/relay.mjs ./
LABEL io.rocketchat.agent-core.browser-driver="1"
# The session launches here, on the read-only root. The single-file preview launches from /tmp. An online session
# launches from online/, where only online.json exists (ADR 0081 P5 policies; loopback and files blocked).
RUN mkdir -p /etc/chromium/policies/managed online \
  && printf '%s\n' '{"URLBlocklist":["*"],"URLAllowlist":["http://127.0.0.1:8080/"],"DownloadRestrictions":3}' > offline.json \
  && printf '%s\n' '{"EncryptedClientHelloEnabled":false,"WebRtcIPHandling":"disable_non_proxied_udp","HttpsOnlyMode":"force_enabled","QuicAllowed":false,"BuiltInDnsClientEnabled":false,"DnsOverHttpsMode":"off","DownloadRestrictions":3,"URLBlocklist":["file://*","localhost","127.0.0.1","[::1]"],"BrowserSignin":0,"ComponentUpdatesEnabled":false}' > online/online.json \
  && ln -s /proc/self/cwd/offline.json /etc/chromium/policies/managed/offline.json \
  && ln -s /proc/self/cwd/online.json /etc/chromium/policies/managed/online.json
USER 1000:1000
WORKDIR /tmp
