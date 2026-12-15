import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

// Readers for the archives a log bundle comes in: zip, gzip and tar, on
// Node's own zlib. They run in the unpack worker (unpack-worker.ts) and never
// write a file: every entry stays in memory. Each decompression is capped by
// zlib's maxOutputLength, which stops it as soon as the output passes the cap,
// so an archive cannot unpack to more than its caller allows, whatever sizes
// its headers claim.

/** Why an archive or one of its entries cannot be read, in words the model can pass on. */
export class Unreadable extends Error {}

/** An entry that unpacks to more than the cap it was given. */
export class TooLarge extends Unreadable {
  constructor() { super("unpacks to more than the caps allow"); }
}

export type Format = "zip" | "gzip" | "tar" | "pdf";

/** The format the bytes start with, or undefined. The name the uploader gave is not trusted. */
export function formatOf(bytes: Uint8Array): Format | undefined {
  const starts = (...values: number[]) => values.every((value, index) => bytes[index] === value);
  if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06)) return "zip";
  if (starts(0x1f, 0x8b)) return "gzip";
  if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) return "pdf";
  if (isTar(bytes)) return "tar";
  return undefined;
}

const ascii = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8", { fatal: false });

/** A tar header: "ustar" at 257, or an old-style header whose checksum holds. */
function isTar(bytes: Uint8Array): boolean {
  if (bytes.length < 512) return false;
  if (ascii.decode(bytes.subarray(257, 262)) === "ustar") return true;
  return checksumHolds(bytes.subarray(0, 512)) && bytes[0] !== 0;
}

function checksumHolds(header: Uint8Array): boolean {
  const stored = Number.parseInt(ascii.decode(header.subarray(148, 156)).replace(/\0.*$/s, "").trim(), 8);
  if (!Number.isSafeInteger(stored)) return false;
  let sum = 0;
  for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index] ?? 0;
  return sum === stored;
}

/**
 * One file inside an archive: its path in it and a way to unpack its bytes
 * under a cap. `inflates` is true when unpacking makes new bytes; a stored
 * zip entry or a tar entry is a view of bytes already counted.
 */
export interface Packed { path: string; inflates: boolean; unpack: (most: number) => Uint8Array }

/** Unpacks under a cap; past it, or when the data is damaged, the entry is unreadable. */
function capped(run: (most: number) => Uint8Array, most: number): Uint8Array {
  try {
    return run(most);
  } catch (error) {
    if (error instanceof RangeError || (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") throw new TooLarge();
    throw new Unreadable("its compressed data is damaged");
  }
}

/** The bytes a gzip file unpacks to, every member of it, at most `most`. */
export function gunzip(bytes: Uint8Array, most: number): Uint8Array {
  return capped((cap) => gunzipSync(bytes, { maxOutputLength: Math.max(1, cap) }), most);
}

/**
 * The files of a zip archive, from its central directory, at most `most`.
 * Each entry's local header must agree with the directory on its name,
 * method and encryption. An entry encrypted in either makes the whole
 * archive unreadable; ZIP64 archives and entries compressed by anything but
 * deflate or stored are not read.
 */
export function zipEntries(bytes: Uint8Array, most = Number.POSITIVE_INFINITY, complete = false): (Packed & { regular: boolean })[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => { if (at < 0 || at + 2 > bytes.length) throw new Unreadable("the archive is damaged"); return view.getUint16(at, true); };
  const u32 = (at: number) => { if (at < 0 || at + 4 > bytes.length) throw new Unreadable("the archive is damaged"); return view.getUint32(at, true); };
  // The end-of-central-directory record is in the last 64 KB and 22 bytes.
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (u32(at) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw new Unreadable("the archive is damaged: it has no central directory");
  const count = u16(end + 10);
  const directory = u32(end + 16);
  if (count === 0xffff || directory === 0xffffffff) throw new Unreadable("ZIP64 archives are not read");
  if (complete && (count > most || u16(end + 4) || u16(end + 6) || u16(end + 8) !== count ||
      directory + u32(end + 12) !== end || end + 22 + u16(end + 20) !== bytes.length)) throw new Unreadable("invalid zip directory");
  const entries: (Packed & { regular: boolean })[] = [];
  let at = directory;
  for (let index = 0; index < count && entries.length < most; index += 1) {
    if (u32(at) !== 0x02014b50) throw new Unreadable("the archive is damaged");
    const flags = u16(at + 8), method = u16(at + 10), compressed = u32(at + 20);
    const nameLength = u16(at + 28), extraLength = u16(at + 30), commentLength = u16(at + 32), local = u32(at + 42);
    if (at + 46 + nameLength > bytes.length) throw new Unreadable("the archive is damaged");
    const name = bytes.subarray(at + 46, at + 46 + nameLength);
    const attributes = u32(at + 38), type = attributes >>> 28, size = u32(at + 24), crc = u32(at + 16);
    // Unix type bits, or a DOS regular file with no directory, volume or device bit.
    const regular = (type === 0 || type === 8) && (attributes & 0x58) === 0;
    const path = complete ? ascii.decode(name) : utf8.decode(name);
    at += 46 + nameLength + extraLength + commentLength;
    if ((flags & 1) !== 0) throw new Unreadable("the archive is encrypted; encrypted archives are refused");
    if (u32(local) !== 0x04034b50) throw new Unreadable("the archive is damaged");
    if ((u16(local + 6) & 1) !== 0) throw new Unreadable("the archive is encrypted; encrypted archives are refused");
    const localName = u16(local + 26);
    if (u16(local + 8) !== method || localName !== nameLength || local + 30 + localName > bytes.length || !bytes.subarray(local + 30, local + 30 + localName).every((byte, offset) => byte === name[offset])) {
      throw new Unreadable("the archive is damaged: a file's header disagrees with the archive's directory");
    }
    if (path.endsWith("/")) {
      if (complete) throw new Unreadable("expected regular files");
      continue;
    }
    const start = local + 30 + localName + u16(local + 28);
    if (start + compressed > bytes.length) throw new Unreadable("the archive is damaged");
    const data = bytes.subarray(start, start + compressed);
    if (complete && (start + compressed > directory || (flags & ~0x80e) !== 0)) throw new Unreadable("invalid zip entry");
    entries.push({ path, regular, inflates: method !== 0, unpack: (most) => {
      if (complete && size > most) throw new TooLarge();
      if (method !== 0 && method !== 8) throw new Unreadable("it is compressed in a way that is not read");
      const result = method === 0 ? data : capped((cap) => inflateRawSync(data, { maxOutputLength: Math.max(1, cap) }), most);
      if (result.length > most) throw new TooLarge();
      if (complete && (result.length !== size || crc32(result) !== crc)) throw new Unreadable("invalid zip data");
      return result;
    } });
  }
  if (complete && at !== end) throw new Unreadable("invalid zip directory");
  return entries;
}

const field = (header: Uint8Array, from: number, length: number) => utf8.decode(header.subarray(from, from + length)).replace(/\0.*$/s, "");

/**
 * The regular files of a tar archive, with GNU long names and pax paths, at most `most`.
 * The archive is already unpacked, so each entry is a view of its bytes.
 */
export function tarEntries(bytes: Uint8Array, most = Number.POSITIVE_INFINITY): Packed[] {
  const entries: Packed[] = [];
  let at = 0;
  let longName: string | undefined;
  while (at + 512 <= bytes.length && entries.length < most) {
    const header = bytes.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    if (!checksumHolds(header)) throw new Unreadable("the archive is damaged");
    if (((header[124] ?? 0) & 0x80) !== 0) throw new Unreadable("the archive holds a file too large to read");
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new Unreadable("the archive is damaged");
    const start = at + 512;
    if (start + size > bytes.length) throw new Unreadable("the archive is damaged: it ends inside a file");
    const data = bytes.subarray(start, start + size);
    const type = String.fromCharCode(header[156] ?? 0);
    const prefix = ascii.decode(header.subarray(257, 262)) === "ustar" ? field(header, 345, 155) : "";
    if (type === "L") longName = utf8.decode(data).replace(/\0.*$/s, "");
    else if (type === "x") longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(utf8.decode(data))?.[1] ?? longName;
    else {
      if (type === "0" || type === "\0" || type === "7") {
        const path = longName ?? (prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`);
        entries.push({ path, inflates: false, unpack: (most) => { if (data.length > most) throw new TooLarge(); return data; } });
      }
      longName = undefined;
    }
    at = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}
