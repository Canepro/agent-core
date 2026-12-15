FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
WORKDIR /app
# MASTRA_TELEMETRY_DISABLED: the engine's own usage reporting to its vendor stays off (service/telemetry.ts).
# AGENT_CORE_SKILLS_DIR: the image carries no skills. A deployment mounts its skills source there (deploy/engine/compose.yml)
# or copies it in from its skills content image (deploy/skills/); with nothing there the engine runs with no skills.
ENV NODE_ENV=production AGENT_CORE_SKILLS_DIR=/var/lib/agent-core/skills NODE_NO_WARNINGS=1 MASTRA_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/ --replace-registry-host=never --node-options='' \
  && npm cache clean --force && rm -rf /root/.npm
# Node 22 runs the TypeScript sources directly by stripping types.
COPY service/ service/
# Every team folder; AGENT_CORE_TEAM picks one at start-up (ADR 0031).
COPY teams/ teams/
# The operator CLI (ADR 0033) and what it reads: it acts on the service beside it.
COPY version.txt ./
# about_me reads the running release's changelog (#220).
COPY CHANGELOG.md ./
COPY tools/token-app/app.json tools/token-app/app.json
COPY tools/cli/ tools/cli/
RUN printf '#!/bin/sh\nexec node /app/tools/cli/main.ts "$@"\n' > /usr/local/bin/agent-core && chmod 755 /usr/local/bin/agent-core
ENV AGENT_CORE_CLI_IMAGE=1
# Where agent files live when TOKEN_AGENT_WORKSPACE_ROOT names it (ADR 0070): owned by the service's user, 0700, so a
# fresh volume mounted here starts with that owner and mode, and start-up accepts it. The same for the folder that holds
# the sandbox runner's socket (deploy/engine/compose.sandbox.yml), which the runner refuses unless it is 0700 and its own.
RUN mkdir -p /var/lib/agent-core/files /run/sandbox-runner && chown 1000:1000 /var/lib/agent-core/files /run/sandbox-runner \
  && chmod 0700 /var/lib/agent-core/files /run/sandbox-runner
USER 1000:1000
EXPOSE 8080
CMD ["node", "service/main.ts"]
