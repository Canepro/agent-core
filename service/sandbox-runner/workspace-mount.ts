// Whether the workspace root sits on its own bounded storage, read from this process's mount table
// (/proc/self/mountinfo). A box can fill whatever filesystem holds its thread's folder, so that folder must not be on
// `/` or on Docker's data root: a full root stops the host, and a full data root stops every container. The root's
// covering mount must be a different device from `/` and from the files Docker places in every container it starts
// (/etc/hosts, /etc/hostname, /etc/resolv.conf live on its data root), and it must be bounded: a tmpfs with a size,
// a filesystem mounted with quotas, or a block device of its own. The runner and the Docker daemon must see the
// workspace root at the same path (deploy/engine/compose.sandbox.yml), so this check reads the mount the boxes get.

export interface WorkspaceMount {
  /** The root is on its own mount, a device apart from `/` and from Docker's data root. */
  mountOk: boolean;
  /** That mount is size-bounded or carries quotas. */
  quotaBacked: boolean;
}

interface MountLine { root: string; point: string; device: string; type: string; source: string; options: string[] }

/** mountinfo escapes space, tab, newline and backslash as three octal digits. */
const unescape = (field: string): string => field.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(parseInt(code, 8)));

function parse(text: string): MountLine[] {
  const lines: MountLine[] = [];
  for (const line of text.split("\n")) {
    const fields = line.split(" ");
    const dash = fields.indexOf("-");
    const [device, root, point] = [fields[2], fields[3], fields[4]];
    const [type, source, superOptions] = [fields[dash + 1], fields[dash + 2], fields[dash + 3]];
    if (dash < 6 || device === undefined || root === undefined || point === undefined || type === undefined || source === undefined) continue;
    lines.push({ root: unescape(root), point: unescape(point), device, type, source: unescape(source), options: [...(fields[5] ?? "").split(","), ...(superOptions ?? "").split(",")] });
  }
  return lines;
}

/** The mount that holds `path`: the last listed of the longest mount points at or above it, as later mounts cover earlier ones. */
function covering(mounts: readonly MountLine[], path: string): MountLine | undefined {
  let best: MountLine | undefined;
  for (const mount of mounts) {
    const holds = mount.point === "/" || path === mount.point || path.startsWith(`${mount.point}/`);
    if (holds && (best === undefined || mount.point.length >= best.point.length)) best = mount;
  }
  return best;
}

const quotaOption = /^(?:(?:usr|grp|prj|u|g|p)?quota|(?:usr|grp)jquota=.*)$/;
const projectQuotaOption = /^(?:prj|p)quota$/;
const dockerFiles = new Set(["/etc/hosts", "/etc/hostname", "/etc/resolv.conf"]);

/** The workspace root's mount, judged from a mountinfo text. */
export function workspaceMount(mountinfo: string, root: string): WorkspaceMount {
  const mounts = parse(mountinfo);
  const own = covering(mounts, root);
  const top = covering(mounts, "/");
  if (own === undefined || top === undefined) return { mountOk: false, quotaBacked: false };
  const dockerDevices = new Set(mounts.filter((mount) => dockerFiles.has(mount.point)).map((mount) => mount.device));
  const mountOk = own.point !== "/" && own.device !== top.device && !dockerDevices.has(own.device);
  const sized = own.type === "tmpfs" && own.options.some((option) => /^size=[1-9]/.test(option));
  // On a subdirectory bind of a shared filesystem, only directory-scoped project quotas count (heuristic; does not check project id assignment).
  const quota = own.options.some((option) => (own.root === "/" ? quotaOption : projectQuotaOption).test(option));
  const blockDevice = own.source.startsWith("/dev/") && own.type !== "tmpfs" && own.root === "/";
  return { mountOk, quotaBacked: mountOk && (sized || quota || blockDevice) };
}
