import { lstatSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Resolves `path` and walks every folder from it up to `/`. Each must be a real folder (not a link) owned by the
 * runner, root or `alsoUid`, with no group or other write bit unless root owns it with the sticky bit set.
 * Returns the resolved path, or undefined when a folder fails the rule or cannot be read.
 */
export function safeAncestors(path: string, alsoUid?: number): string | undefined {
  try {
    const real = realpathSync(path), uid = process.getuid ? process.getuid() : 0;
    for (let at = real; ; at = dirname(at)) {
      const st = lstatSync(at), sticky = st.uid === 0 && (st.mode & 0o1000) !== 0;
      if (!st.isDirectory() || ![uid, 0, alsoUid].includes(st.uid) || ((st.mode & 0o022) !== 0 && !sticky)) return undefined;
      if (dirname(at) === at) return real;
    }
  } catch { return undefined; }
}
