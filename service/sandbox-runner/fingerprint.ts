import type { IsolationLevel } from "./protocol.ts";

// What a box checks about its own runtime before it runs anything. The daemon's runtime name is only a label: Docker
// can register `runsc` with runc's binary behind it, so the runner never takes the name as proof. Each box reads,
// as its own non-root user with every capability dropped, a fact the runtime it was promised must show:
// - `gvisor`: gVisor's kernel answers `/proc/version` with `Linux version <release> ` and a fixed build stamp. The
//   release moves between gVisor versions (4.4.0, then 4.19.0-gvisor, 5.15.0-gvisor with RDMA), so the check takes
//   any one release word. An ordinary Linux kernel prints `(user@host) (compiler)` between the release and its stamp,
//   so runc registered as `runsc` fails. A modified host kernel or a privileged runtime hook could supply the text, but
//   both need root on the host: this catches a misconfigured host, not a hostile one.
// - `container`: the kernel reports a seccomp filter (`Seccomp: 2`) and no-new-privileges (`NoNewPrivs: 1`) on the
//   box's own process.
// On a mismatch the box exits 119 before the command runs. On a match it writes `verifiedLine` to stderr first, and
// only then hands over to the command, so the command cannot forge or erase the runtime's answer: the runner reads
// it as the first line of stderr and strips it.

const gvisorStamp = "#1 SMP Sun Jan 10 15:06:54 PST 2016";
/** The shape of gVisor's `/proc/version` line: one release word, then gVisor's fixed build stamp. */
export const gvisorProcVersion = new RegExp(`^Linux version \\S+ ${gvisorStamp}$`);
export const verifiedLine = "agent-core-box-verified";
/** The exit code of a box whose runtime did not match; the command never ran. */
export const mismatchExit = 119;

/** The shell text that exits `mismatchExit` unless the box's runtime is the one `isolation` names. POSIX sh only. */
export function fingerprintCheck(isolation: IsolationLevel): string {
  if (isolation === "gvisor") {
    // `r` is the line without gVisor's prefix and stamp; it must be one non-empty word and rebuild the whole line.
    return `v=; IFS= read -r v </proc/version; r=\${v#'Linux version '}; r=\${r%' ${gvisorStamp}'}; case $r in ''|*' '*|*'\t'*) exit ${String(mismatchExit)};; esac; [ "$v" = "Linux version $r ${gvisorStamp}" ] || exit ${String(mismatchExit)}`;
  }
  if (isolation === "container") {
    // The kernel writes each field as its name, a colon, one tab and the value.
    return `s=0; n=0; while IFS= read -r l; do case $l in "Seccomp:\t2") s=1;; "NoNewPrivs:\t1") n=1;; esac; done </proc/self/status; [ "$s$n" = 11 ] || exit ${String(mismatchExit)}`;
  }
  return `exit ${String(mismatchExit)}`;
}

/**
 * A Docker box's entrypoint: `/bin/sh -c <check> box`, with the command as the one Cmd argument (`$1`). After the
 * check it writes `verifiedLine` to stderr and replaces itself with `/bin/sh -c "$1"`.
 */
export function boxEntrypoint(isolation: IsolationLevel): string[] {
  return ["/bin/sh", "-c", `${fingerprintCheck(isolation)}; printf '%s\\n' ${verifiedLine} >&2 || exit ${String(mismatchExit)}; exec /bin/sh -c "$1"`, "box"];
}

/** Whether stderr starts with the runtime's answer, and stderr without it. */
export function splitVerified(stderr: string): { verified: boolean; stderr: string } {
  const prefix = `${verifiedLine}\n`;
  return stderr.startsWith(prefix) ? { verified: true, stderr: stderr.slice(prefix.length) } : { verified: false, stderr };
}
