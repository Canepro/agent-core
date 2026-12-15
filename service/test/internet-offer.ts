import type { RunnerDoctor } from "../sandbox-runner/protocol.ts";

export const readyDoctor: RunnerDoctor = {
  isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: true,
  egress: true, internetCeiling: "full", commandImage: `sha256:${"a".repeat(64)}`, runnerRevision: "b".repeat(64), incarnation: "incarnation-01234567",
};
