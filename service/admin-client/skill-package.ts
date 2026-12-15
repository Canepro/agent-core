import { closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { type SkillFile, skillLimits, skillName, skillSegment } from "../skill-package.ts";
import { containsSecretShape } from "../tools/secret-shapes.ts";

/** Stable ZIP32, regular files only. The engine independently validates every entry in the unpack worker. */
function archive(files: SkillFile[]): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const { path, bytes } of files) {
    const name = Buffer.from(path), data = deflateRawSync(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(bytes), 14); local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50); header.writeUInt16LE(0x0314, 4); local.copy(header, 6, 4);
    header.writeUInt32LE(0x81a40000, 38); header.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(header, name);
    offset += local.length + name.length + data.length;
    if (offset > skillLimits.wire) throw new Error("skill-archive-refused");
  }
  const directory = Buffer.concat(central);
  if (offset + directory.length + 22 > skillLimits.wire) throw new Error("skill-archive-refused");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Bound the walk and each read before allocating. Never follow a link or open a pipe for a blocking read. */
export function packSkill(folder: string) {
  const path = resolve(folder), root = realpathSync(path), name = basename(path);
  const refused = new Error("skill-archive-refused");
  if (!folder || !skillName.test(name) || !lstatSync(path).isDirectory()) throw refused;
  const files: SkillFile[] = [];
  let total = 0, visited = 0;
  const walk = (dir: string, parts: string[]) => {
    if (parts.length >= skillLimits.depth || realpathSync(dir) !== dir) throw refused;
    const handle = opendirSync(dir);
    const names: string[] = [];
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (++visited > skillLimits.entries * skillLimits.depth) throw refused;
        if (entry.name.startsWith(".")) throw new Error("skill-hidden-entry");
        if (!skillSegment.test(entry.name)) throw refused;
        names.push(entry.name);
      }
    } finally { handle.closeSync(); }
    for (const segment of names.sort()) {
      const file = join(dir, segment), key = [...parts, segment];
      const info = lstatSync(file);
      if (info.isDirectory()) { walk(file, key); continue; }
      if (!info.isFile() || files.length >= skillLimits.entries || realpathSync(file) !== file) throw refused;
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        total += stat.size;
        if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== info.ino || stat.dev !== info.dev || total > skillLimits.total ||
          stat.size > (key.length === 2 && segment === "SKILL.md" ? skillLimits.markdown : skillLimits.file)) throw refused;
        const bytes = Buffer.alloc(stat.size);
        if (readSync(fd, bytes) !== bytes.length || fstatSync(fd).size !== bytes.length) throw refused;
        if (containsSecretShape(bytes.toString("utf8")) || containsSecretShape(key.join("/"))) throw new Error("skill-holds-secret");
        files.push({ path: key.join("/"), bytes });
      } finally { closeSync(fd); }
    }
  };
  walk(root, [name]);
  if (!files.some((file) => file.path === name + "/SKILL.md")) throw refused;
  return { name, bytes: archive(files), count: files.length };
}
