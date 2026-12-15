# ADR 0081 section 3. The egress gate in front of Smokescreen: one container per online conversation, created only
# by the sandbox runner, which passes the gate's one argument (service/sandbox-egress/argument.ts).
# node tools/images/verify-egress-pin.ts deploy/engine/egress.Dockerfile && docker build --file deploy/engine/egress.Dockerfile --tag agent-core-egress:local .
# Smokescreen v1.0.1 (MIT, source commit b464c02dc079) and Node (MIT) ship their licences under /usr/share/doc.
# The base is distroless cc with Node copied from the pinned node image, so the Node version follows .nvmrc.
FROM ghcr.io/stripe/smokescreen:v1.0.1@sha256:e62052a184ce5ef97c32b00a32583fc5376d4ca5d9ec941cf9a4566eef0556e8 AS smokescreen
FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da AS node

FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f
COPY --from=node /usr/local/bin/node /nodejs/bin/node
COPY --from=node /usr/local/LICENSE /usr/share/doc/node/LICENSE
COPY --from=smokescreen /smokescreen /smokescreen
ADD --checksum=sha256:87f4c6e8082dfe39d705be46f91dd329cfca135cbabff1ebdd278e934b9964ea https://raw.githubusercontent.com/stripe/smokescreen/b464c02dc079a541730affa3912dc1252618478f/LICENSE.txt /usr/share/doc/smokescreen/LICENSE.txt
COPY service/workspace/egress-policy.ts /app/service/workspace/
COPY service/sandbox-egress/argument.ts service/sandbox-egress/gate.ts service/sandbox-egress/main.ts /app/service/sandbox-egress/
USER 65532:65532
# The gate prints nothing (ADR 0081 section 7), Node's own warnings included. The runner starts it with exactly
# ["/nodejs/bin/node", "--no-warnings", "/app/service/sandbox-egress/main.ts", <argument>]; the environment flag is a
# second guard for any other start.
ENV NODE_OPTIONS=--no-warnings
ENTRYPOINT ["/nodejs/bin/node", "--no-warnings", "/app/service/sandbox-egress/main.ts"]
