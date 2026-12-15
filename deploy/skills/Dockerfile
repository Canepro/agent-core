# The skills content image: one deployment's skills source (deploy/skills/README.md). The operator stages the pinned skills, their
# pin and the sidecar into content/ with `agent-core skills fetch --pin <pin-file>`, and the engine pod's
# init container copies /skills into the folder the engine reads (AGENT_CORE_SKILLS_DIR). It holds no key and runs only
# that copy. The base is the engine image's own, so a node that runs the engine already has its layers.
FROM node:22.23.4-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da
COPY --chown=1000:1000 content/ /skills/
USER 1000:1000
