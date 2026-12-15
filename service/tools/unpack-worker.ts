import type { SkillArchive } from "./skill-archive.ts";
import { getDocumentProxy } from "unpdf";
import { formatOf, gunzip, type Packed, tarEntries, TooLarge, Unreadable, zipEntries } from "./archive.ts";
import { fileKind, maxImageBytes, maxTextFileBytes, refusalReason, unpackCaps } from "./files.ts";
import { emlEntries, looksLikeMail, msgEntries } from "./mail.ts";
import { docxText, xlsxText } from "./office.ts";

// The child process that unpacks one document for a file read (unpack.ts
// forks it). It runs apart from the service so that its time and memory are
// capped: the kernel stops it at unpackCaps.memoryMb, and the service at
// unpackCaps.ms. It reads the document's bytes, answers once and exits; it
// writes no file and prints nothing, so no file's name or text reaches the
// service's log.

/** What the service asks: the document's bytes and name, and the numbered entry of an archive to read. */
export interface SkillRequest { bytes: Uint8Array; skill: true }
export interface UnpackRequest { bytes: Uint8Array; name: string; entry?: number | undefined }

type DocKind = "pdf" | "docx" | "xlsx";

/** One file inside an archive, numbered from 1 in the order the archive holds them. */
export interface Listed { entry: number; path: string; size: number; kind: "text" | "image" | DocKind | "refused"; reason?: string }

/**
 * A document's text: a PDF's pages up to unpackCaps.pdfPages, a Word file's
 * body, or an Excel file's cell values sheet by sheet. Extraction stops only
 * at a page, paragraph or row, once the text reaches unpackCaps.docText, and
 * never holds more than twice that: a page or paragraph that would pass that
 * ceiling is left out whole (`leftOut`), with everything after it. The text is
 * never cut here; the service redacts all of it, then caps it at
 * unpackCaps.docText (unpack.ts).
 */
export interface DocText { kind: DocKind; text: string; empty: boolean; leftOut?: boolean; pages?: { count: number; read: number }; sheets?: { count: number; read: number; rowsCut: number; cellsCut: number } }

/** What was read of the entry asked for. */
export type EntryRead = { entry: number; path: string; size: number } & ({ text: Uint8Array } | { image: Uint8Array } | { doc: DocText } | { error: string });

export type Unpacked =
  | { error: string }
  | { format: "text"; doc: DocText }
  | { format: "archive" | "mail"; entries: Listed[]; complete: boolean; unpackedBytes: number; notes: string[]; read?: EntryRead };

const deadline = Date.now() + unpackCaps.ms - 1500;

/**
 * The text of a PDF's pages, without rendering. pdf.js parses the embedded
 * fonts to read their text, but with these options it runs no script, reads
 * no system font and, with useWasm off, compiles nothing from the file to
 * WebAssembly (it would compile a PostScript function a Type 3 glyph
 * paints). The JBIG2 and OpenJPEG image decoders stay unregistered on
 * purpose, so a JBIG2 or JPEG 2000 image inside a glyph is skipped; pdf.js
 * still decodes other images in a glyph in JavaScript. Only getDocumentProxy
 * may be imported from unpdf (eslint.config.js). A PDF with a password is
 * refused.
 */
async function pdfText(bytes: Uint8Array): Promise<DocText | { error: string }> {
  let document;
  try {
    document = await getDocumentProxy(new Uint8Array(bytes), { verbosity: 0, stopAtErrors: false, disableFontFace: true, useSystemFonts: false, enableXfa: false, useWasm: false });
  } catch (error) {
    if ((error as { name?: unknown }).name === "PasswordException") return { error: "This PDF is protected by a password; it cannot be read." };
    return { error: "This PDF is damaged or not a PDF, whatever its name says; it cannot be read." };
  }
  try {
    const parts: string[] = [];
    let bytesRead = 0;
    let pagesRead = 0;
    let anyText = false;
    let leftOut = false;
    for (let number = 1; number <= Math.min(document.numPages, unpackCaps.pdfPages); number += 1) {
      if (bytesRead >= unpackCaps.docText || Date.now() > deadline) break;
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map((item) => "str" in item ? `${item.str}${item.hasEOL ? "\n" : ""}` : "").join("");
      page.cleanup();
      const trimmed = text.trim();
      const part = `[page ${String(number)}]\n${trimmed}\n\n`;
      // A page that would pass the hard ceiling is left out whole, never cut, and the read stops there.
      if (bytesRead + Buffer.byteLength(part) > 2 * unpackCaps.docText) { leftOut = true; break; }
      anyText ||= trimmed !== "";
      parts.push(part);
      bytesRead += Buffer.byteLength(part);
      pagesRead = number;
    }
    return { kind: "pdf", empty: !anyText, pages: { count: document.numPages, read: pagesRead }, text: parts.join(""), ...(leftOut ? { leftOut } : {}) };
  } finally {
    await document.loadingTask.destroy();
  }
}

const extensionOf = (name: string) => /\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1]?.toLowerCase() ?? "";

/** Word or Excel, by the file's name. */
function officeKind(name: string): "docx" | "xlsx" | undefined {
  const extension = extensionOf(name);
  return extension === "docx" || extension === "xlsx" ? extension : undefined;
}

type Container = "zip" | "gzip" | "tar" | "eml" | "msg";

/** What holds other files: an email by its name, an archive by its first bytes; undefined when the bytes are not what the name says. */
function containerOf(bytes: Uint8Array, name: string): Container | undefined {
  const extension = extensionOf(name);
  if (extension === "eml") return looksLikeMail(bytes) ? "eml" : undefined;
  if (extension === "msg") return isCompound(bytes) ? "msg" : undefined;
  const format = formatOf(bytes);
  return format === "pdf" ? undefined : format;
}

/** An OLE compound file: an Office file protected by a password, or one in the old .doc or .xls format. */
const isCompound = (bytes: Uint8Array) => [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1].every((value, index) => bytes[index] === value);

/** The text of a PDF, Word or Excel file, by its name and its first bytes. */
async function documentText(bytes: Uint8Array, name: string): Promise<DocText | { error: string }> {
  const office = officeKind(name);
  if (office === undefined) return formatOf(bytes) === "pdf" ? pdfText(bytes) : { error: "This file is not the PDF its name says; it cannot be read." };
  if (isCompound(bytes)) return { error: "This Office file is protected by a password, or saved in the old .doc or .xls format; ask for it as .docx, .xlsx or PDF without a password." };
  if (formatOf(bytes) !== "zip") return { error: "This file is not the Word or Excel file its name says; it cannot be read." };
  try {
    return { kind: office, ...(office === "docx" ? docxText(bytes) : xlsxText(bytes, deadline)) };
  } catch (error) {
    if (error instanceof TooLarge) return { error: "This document unpacks to more than the caps allow; it cannot be read." };
    if (error instanceof Unreadable) return { error: `This document cannot be read: ${error.message}.` };
    throw error;
  }
}

/** The walk through an archive: what is listed so far, the bytes unpacked, and each readable file's bytes by its number. */
interface Walk { listed: Listed[]; unpacked: number; notes: Set<string>; complete: boolean; bytes: Map<number, Uint8Array> }

const leafCap = { text: maxTextFileBytes, image: maxImageBytes, pdf: maxTextFileBytes } as const;
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Lists one archive's files, and the files of the archives inside it, down to unpackCaps.depth. */
async function walkArchive(entries: Packed[], prefix: string, depth: number, walk: Walk): Promise<void> {
  for (const packed of entries) {
    if (!walk.complete) return;
    if (walk.listed.length >= unpackCaps.entries) { walk.complete = false; walk.notes.add(`Only the first ${String(unpackCaps.entries)} files are listed.`); return; }
    if (Date.now() > deadline) { walk.complete = false; walk.notes.add("Unpacking stopped at its time limit; the list is partial."); return; }
    await visit(packed, `${prefix}${packed.path}`, depth, walk);
  }
}

function stopped(walk: Walk): void {
  walk.complete = false;
  walk.notes.add(`Unpacking stopped at ${String(unpackCaps.bytes / 1024 / 1024)} MB; the list is partial.`);
}

function list(walk: Walk, item: Omit<Listed, "entry">, bytes?: Uint8Array): void {
  const listed = { entry: walk.listed.length + 1, ...item };
  walk.listed.push(listed);
  if (bytes !== undefined) walk.bytes.set(listed.entry, bytes);
}

async function visit(packed: Packed, path: string, depth: number, walk: Walk): Promise<void> {
  const kind = fileKind(baseName(path));
  if (kind === undefined) { list(walk, { path, size: 0, kind: "refused", reason: refusalReason(baseName(path)) }); return; }
  // Only bytes that decompression makes count against the archive's cap; a view of bytes already counted does not.
  const room = packed.inflates ? unpackCaps.bytes - walk.unpacked : Number.POSITIVE_INFINITY;
  // One byte more than a file's own cap tells a file over it from one at it.
  const own = kind === "document" ? Number.POSITIVE_INFINITY : leafCap[kind] + 1;
  let bytes: Uint8Array;
  try {
    if (room <= 0) throw new TooLarge();
    bytes = packed.unpack(Math.min(room, own));
  } catch (error) {
    // A failed decompression may have made up to its cap before it stopped; that counts too, so failures cannot repeat for free.
    if (packed.inflates) walk.unpacked += Math.max(0, Math.min(room, own));
    // Past what is left of the archive's bytes, the walk stops; past the file's own cap, only the file is refused.
    if (error instanceof TooLarge && room < own) { stopped(walk); return; }
    list(walk, { path, size: 0, kind: "refused", reason: error instanceof Unreadable ? error.message : "it could not be unpacked" });
    return;
  }
  if (packed.inflates) walk.unpacked += bytes.length;
  if (kind === "text" || kind === "image") {
    if (bytes.length > leafCap[kind]) { list(walk, { path, size: bytes.length, kind: "refused", reason: `larger than ${String(leafCap[kind] / 1024 / 1024)} MB` }); return; }
    list(walk, { path, size: bytes.length, kind }, bytes);
    return;
  }
  const office = officeKind(baseName(path));
  if (office !== undefined) { list(walk, { path, size: bytes.length, kind: office }, bytes); return; }
  if (extensionOf(path) === "pdf") { list(walk, formatOf(bytes) === "pdf" ? { path, size: bytes.length, kind: "pdf" } : { path, size: bytes.length, kind: "refused", reason: "not the PDF its name says" }, bytes); return; }
  const container = containerOf(bytes, baseName(path));
  if (container === undefined) { list(walk, { path, size: bytes.length, kind: "refused", reason: "not the archive or message its name says" }); return; }
  if (depth > unpackCaps.depth) { list(walk, { path, size: bytes.length, kind: "refused", reason: `archives nested more than ${String(unpackCaps.depth)} deep are not unpacked` }); return; }
  try {
    await walkArchive(await entriesOf(bytes, container, path, walk), `${path}/`, depth + 1, walk);
  } catch (error) {
    if (error instanceof TooLarge) { stopped(walk); return; }
    list(walk, { path, size: bytes.length, kind: "refused", reason: error instanceof Unreadable ? error.message : "it could not be unpacked" });
  }
}

/** The files of an archive or message. A gzip file is one file, or a tar archive; a message is itself and its attachments. */
async function entriesOf(bytes: Uint8Array, format: Container, path: string, walk: Walk): Promise<Packed[]> {
  if (format === "zip") return zipEntries(bytes, unpackCaps.entries + 1);
  if (format === "tar") return tarEntries(bytes, unpackCaps.entries + 1);
  if (format === "eml" || format === "msg") {
    const room = unpackCaps.bytes - walk.unpacked;
    if (room <= 0) throw new TooLarge();
    const mail = format === "eml" ? await emlEntries(bytes, room) : msgEntries(bytes, room);
    walk.unpacked += mail.decoded;
    return mail.entries;
  }
  if (walk.unpacked >= unpackCaps.bytes) throw new TooLarge();
  let unpacked: Uint8Array;
  try {
    unpacked = gunzip(bytes, unpackCaps.bytes - walk.unpacked);
  } catch (error) {
    // It may have made all the room left before it failed.
    walk.unpacked = unpackCaps.bytes;
    throw error;
  }
  walk.unpacked += unpacked.length;
  if (formatOf(unpacked) === "tar") return tarEntries(unpacked, unpackCaps.entries + 1);
  // app.log.gz holds app.log; a .tgz that is no tar is one file without a name of its own.
  const name = baseName(path).replace(/\.t?gz$/i, (extension) => extension.toLowerCase() === ".tgz" ? ".tar" : "");
  return [{ path: name, inflates: false, unpack: (most) => { if (unpacked.length > most) throw new TooLarge(); return unpacked; } }];
}

async function unpack({ bytes, name, entry }: UnpackRequest): Promise<Unpacked> {
  if (officeKind(name) !== undefined || extensionOf(name) === "pdf") {
    const doc = await documentText(bytes, name);
    return "error" in doc ? doc : { format: "text", doc };
  }
  const container = containerOf(bytes, name);
  if (container === undefined) {
    const mail = ["eml", "msg"].includes(extensionOf(name));
    return { error: `This file is not ${mail ? "the email" : "a PDF, zip, gzip or tar file"} its name says; it cannot be read.` };
  }
  const mail = container === "eml" || container === "msg";
  const walk: Walk = { listed: [], unpacked: 0, notes: new Set(), complete: true, bytes: new Map() };
  try {
    await walkArchive(await entriesOf(bytes, container, baseName(name), walk), "", 2, walk);
  } catch (error) {
    if (error instanceof Unreadable) return { error: `This ${mail ? "message" : "archive"} cannot be read: ${error.message}.` };
    throw error;
  }
  const base = { format: mail ? "mail" as const : "archive" as const, entries: walk.listed, complete: walk.complete, unpackedBytes: walk.unpacked, notes: [...walk.notes] };
  // With no entry asked for, a message reads itself, and an archive with one readable file, such as app.log.gz, reads that file.
  const readable = walk.listed.filter((item) => item.kind !== "refused");
  const want = entry ?? (mail ? 1 : readable.length === 1 ? readable[0]?.entry : undefined);
  if (want === undefined) return base;
  const asked = walk.listed.find((item) => item.entry === want);
  const content = walk.bytes.get(want);
  if (asked === undefined || content === undefined) {
    const why = asked === undefined ? `the archive lists no entry ${String(want)}` : asked.reason ?? "its type is not read";
    return { ...base, read: { entry: want, path: asked?.path ?? "", size: asked?.size ?? 0, error: `Entry ${String(want)} cannot be read: ${why}.` } };
  }
  const at = { entry: asked.entry, path: asked.path, size: asked.size };
  if (asked.kind === "text" || asked.kind === "image") return { ...base, read: { ...at, ...(asked.kind === "image" ? { image: content } : { text: content }) } };
  const doc = await documentText(content, asked.path);
  return { ...base, read: { ...at, ...("error" in doc ? { error: doc.error } : { doc }) } };
}

// Only as the process unpack.ts forks: importing this module does nothing.
const send = process.argv[1] === import.meta.filename ? process.send?.bind(process) : undefined;
if (send !== undefined) {
  // Silence the libraries; the service ignores this process's output anyway.
  for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const) console[method] = () => undefined;
  process.once("message", (request: UnpackRequest | SkillRequest) => {
    const work: Promise<SkillArchive | Unpacked> = "skill" in request
      ? import("./skill-archive.ts").then(({ skillArchive }) => skillArchive(request.bytes))
      : unpack(request);
    work.then(
      (result) => { send(result, () => { process.exit(0); }); },
      (error: unknown) => {
        // An allocation the data limit refused surfaces as a RangeError; anything else is a file the parsers could not take.
        const memory = error instanceof RangeError && /allocation failed|out of memory/i.test(error.message);
        const answer = { error: memory ? `This file needs more than ${String(unpackCaps.memoryMb)} MB to unpack; it may be built to use up memory. It cannot be read.` : "This file could not be unpacked; it may be damaged." } satisfies Unpacked;
        send(answer, () => { process.exit(0); });
      },
    );
  });
}
