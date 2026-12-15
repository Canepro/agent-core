import { burn, type Entry } from "@kenjiuno/msgreader/lib/Burner.js";
import { TypeEnum } from "@kenjiuno/msgreader/lib/Reader.js";
import { once } from "node:events";
import { crc32, createDeflate, deflateRawSync, gzipSync } from "node:zlib";

// Builds synthetic PDFs and archives for the file tools' tests and the fake
// Zoho's files: nothing here comes from a real document.

/**
 * A PDF of text pages, one line of text per entry, in Helvetica; an empty page list is a PDF with no text. A larger
 * page size holds longer lines: a reader drops text outside the page. `encrypted` adds a standard security handler
 * whose password is unknown, so a reader asks for a password before it reads a page.
 */
export function pdf(pages: string[][], size: [width: number, height: number] = [612, 792], { encrypted = false }: { encrypted?: boolean } = {}): Buffer {
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects.push("<< /Type /Catalog /Pages 2 0 R >>");
  objects.push(`<< /Type /Pages /Kids [${pageIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pages.length)} >>`);
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const [index, lines] of pages.entries()) {
    const escaped = lines.map((line) => line.replace(/[\\()]/g, (character) => `\\${character}`));
    const stream = `BT /F1 12 Tf 72 ${String(size[1] - 72)} Td 14 TL ${escaped.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${String(size[0])} ${String(size[1])}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(pageIds[index]! + 1)} 0 R >>`);
    objects.push(`<< /Length ${String(Buffer.byteLength(stream))} >>\nstream\n${stream}\nendstream`);
  }
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}`;
  // RC4 40-bit with owner and user keys that match no password, the empty one included.
  const encryption = encrypted ? ` /Encrypt << /Filter /Standard /V 1 /R 2 /O <${"a5".repeat(32)}> /U <${"5a".repeat(32)}> /P -4 >> /ID [<${"0f".repeat(16)}> <${"0f".repeat(16)}>]` : "";
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R${encryption} >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

export interface ZipEntry { name: string; data: Buffer | string; store?: boolean; encrypted?: boolean }

/** A zip archive of the entries, deflated unless stored; `encrypted` sets the entry's encryption flag. */
export function zip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const data = entry.store === true ? raw : deflateRawSync(raw);
    const name = Buffer.from(entry.name);
    const flags = (entry.encrypted === true ? 1 : 0) | 0x800;
    const method = entry.store === true ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(flags, 6); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(flags, 8); header.writeUInt16LE(method, 10);
    header.writeUInt32LE(crc32(raw), 16); header.writeUInt32LE(data.length, 20); header.writeUInt32LE(raw.length, 24); header.writeUInt16LE(name.length, 28); header.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    central.push(header, name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A ustar archive of regular files. */
export function tar(entries: { name: string; data: Buffer | string }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    header.write("0000644\0", 100); header.write("0000000\0", 108); header.write("0000000\0", 116);
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257); header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

export const gzip = (data: Buffer | string): Buffer => gzipSync(data);

/** A one-page PDF whose content stream is `megabytes` of spaces, deflated: small to upload, large to decode. */
export async function pdfBomb(megabytes: number): Promise<Buffer> {
  const deflate = createDeflate({ level: 9 });
  const chunks: Buffer[] = [];
  deflate.on("data", (chunk: Buffer) => { chunks.push(chunk); });
  const block = Buffer.alloc(1024 * 1024, 0x20);
  for (let index = 0; index < megabytes; index += 1) {
    if (!deflate.write(block)) await once(deflate, "drain");
  }
  await new Promise<void>((resolve) => { deflate.end(resolve); });
  const stream = Buffer.concat(chunks);
  const head = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n4 0 obj\n<< /Length ${String(stream.length)} /Filter /FlateDecode >>\nstream\n`;
  return Buffer.concat([Buffer.from(head, "latin1"), stream, Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n", "latin1")]);
}

const xmlText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A Word file whose body holds the paragraphs, and a table of the rows when given. */
export function docx(paragraphs: string[], table: string[][] = [], extra: ZipEntry[] = []): Buffer {
  const runs = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${xmlText(text)}</w:t></w:r></w:p>`).join("");
  const rows = table.map((row) => `<w:tr>${row.map((cell) => `<w:tc><w:p><w:r><w:t>${xmlText(cell)}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`).join("");
  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${runs}${rows === "" ? "" : `<w:tbl>${rows}</w:tbl>`}</w:body></w:document>`;
  return zip([{ name: "[Content_Types].xml", data: "<Types/>" }, { name: "word/document.xml", data: body }, ...extra]);
}

/** An Excel workbook of sheets, each a name and its rows of cells; strings go in the shared strings, numbers inline. */
export function xlsx(sheets: { name: string; rows: (string | number)[][] }[], extra: ZipEntry[] = []): Buffer {
  const shared: string[] = [];
  const index = (text: string) => { const at = shared.indexOf(text); if (at >= 0) return at; shared.push(text); return shared.length - 1; };
  const letter = (column: number) => String.fromCharCode(65 + column);
  const sheetXml = sheets.map((sheet) => `<?xml version="1.0"?><worksheet><sheetData>${sheet.rows.map((row, r) => `<row r="${String(r + 1)}">${row.map((cell, c) => typeof cell === "number"
    ? `<c r="${letter(c)}${String(r + 1)}"><v>${String(cell)}</v></c>`
    : `<c r="${letter(c)}${String(r + 1)}" t="s"><v>${String(index(cell))}</v></c>`).join("")}</row>`).join("")}</sheetData></worksheet>`);
  return zip([
    { name: "[Content_Types].xml", data: "<Types/>" },
    { name: "xl/workbook.xml", data: `<?xml version="1.0"?><workbook xmlns:r="r"><sheets>${sheets.map((sheet, i) => `<sheet name="${xmlText(sheet.name)}" sheetId="${String(i + 1)}" r:id="rId${String(i + 1)}"/>`).join("")}</sheets></workbook>` },
    { name: "xl/_rels/workbook.xml.rels", data: `<?xml version="1.0"?><Relationships>${sheets.map((_, i) => `<Relationship Id="rId${String(i + 1)}" Type="worksheet" Target="worksheets/sheet${String(i + 1)}.xml"/>`).join("")}</Relationships>` },
    { name: "xl/sharedStrings.xml", data: `<?xml version="1.0"?><sst>${shared.map((text) => `<si><t>${xmlText(text)}</t></si>`).join("")}</sst>` },
    ...sheetXml.map((data, i) => ({ name: `xl/worksheets/sheet${String(i + 1)}.xml`, data })),
    ...extra,
  ]);
}

/** An Outlook message with a subject, sender, plain body and attachments, as a compound file. */
export function msg(message: { subject: string; sender: string; body?: string; rtf?: Buffer; attachments?: { name: string; data: Buffer | string }[] }): Buffer {
  const entries: Entry[] = [{ name: "Root Entry", type: TypeEnum.ROOT, length: 0, children: [] }];
  const add = (parent: number, entry: Entry) => { entries.push(entry); entries[parent]!.children!.push(entries.length - 1); return entries.length - 1; };
  // The burner reads a provider's whole backing buffer, so each stream gets one of its own, not a slice of Node's pool.
  const document = (parent: number, name: string, data: Buffer) => add(parent, { name, type: TypeEnum.DOCUMENT, length: data.length, binaryProvider: () => Uint8Array.from(data) });
  const text = (value: string) => Buffer.from(value, "utf16le");
  document(0, "__properties_version1.0", Buffer.alloc(32));
  document(0, "__substg1.0_0037001F", text(message.subject));
  document(0, "__substg1.0_0C1A001F", text(message.sender));
  if (message.body !== undefined) document(0, "__substg1.0_1000001F", text(message.body));
  if (message.rtf !== undefined) document(0, "__substg1.0_10090102", message.rtf);
  for (const [index, item] of (message.attachments ?? []).entries()) {
    const folder = add(0, { name: `__attach_version1.0_#${index.toString(16).toUpperCase().padStart(8, "0")}`, type: TypeEnum.DIRECTORY, length: 0, children: [] });
    document(folder, "__properties_version1.0", Buffer.alloc(8));
    document(folder, "__substg1.0_3707001F", text(item.name));
    document(folder, "__substg1.0_37010102", Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data));
  }
  return Buffer.from(burn(entries));
}
