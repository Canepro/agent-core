# The default box image for commands (ADR 0071): a shell, coreutils, git, jq, ripgrep and node, run as user 1000.
# The build context is deploy/engine, narrowed by box.Dockerfile.dockerignore to the two scripts copied in below:
#   docker build --file deploy/engine/box.Dockerfile --tag agent-core-box:<version> deploy/engine
# then set SANDBOX_BOX_IMAGE to the built image's digest (docker image inspect --format '{{.Id}}'). CI publishes the
# same build as agent-core-box. The runner checks the image has no volumes, unsets
# every variable it declares, and runs each box with no network, a read-only root, every capability dropped and its
# own user and limits, whatever the image says. tools/deploy/box-image-pin.test.ts keeps this file free of VOLUME and its
# base on the service image's digest.
FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
# A box has no network, so node's bundled package managers are dead weight and go.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends git jq ripgrep \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
# The probe box's script and a Kubernetes run's start claim, owned by root so the box's user can run them but never
# change them.
COPY --chmod=0555 box-probe.sh /usr/local/lib/agent-core/probe.sh
COPY --chmod=0555 box-claim.mjs /usr/local/lib/agent-core/claim.mjs
USER 1000:1000
WORKDIR /tmp
