// A user run's start claim, baked read-only at /usr/local/lib/agent-core/claim.mjs by box.Dockerfile. On
// Kubernetes it runs as the box Pod's init container, before the box container, with the run's own claim folder
// mounted at /run/claim and nothing else. It creates /run/claim/started only if it does not exist yet, so a second
// Pod of the same run stops here and its command never starts. The box container never mounts the claim folder, so
// the command cannot delete the claim. Exit 0: claimed. Exit 121: another Pod claimed this run first. Exit 120: the
// claim could not be made at all. `started` is made 0600 whatever the container's umask: the engine reads a 0400
// `started` as its own fence, so a box's claim must never look like one.
import { closeSync, fchmodSync, openSync } from "node:fs";
import process from "node:process";

try {
  const fd = openSync("/run/claim/started", "wx", 0o600);
  fchmodSync(fd, 0o600);
  closeSync(fd);
  process.exit(0);
} catch (error) {
  process.exit(error instanceof Error && "code" in error && error.code === "EEXIST" ? 121 : 120);
}
