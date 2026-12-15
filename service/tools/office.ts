import { type Packed, TooLarge, Unreadable, zipEntries } from "./archive.ts";
import { maxTextFileBytes, unpackCaps } from "./files.ts";

// Text and cell values from Word (.docx) and Excel (.xlsx) files, which are
// zip archives of XML. The XML is read by a small tokenizer, not an XML
// parser: no DTD, no entity beyond XML's five and numeric references, no
// external reference, so nothing in a file can expand or fetch anything.
// Only the parts that hold text and values are read; a macro project or an
// embedded object is never opened, let alone run. Each part may unpack to
// maxTextFileBytes and all of them to unpackCaps.bytes. The text kept stops at
// a paragraph or row once it reaches unpackCaps.docText, never inside one, and
// a paragraph that would pass twice that is left out whole (unpack-worker.ts).

/** A document's text as the model reads it, and how much of it was read. */
export interface OfficeText { text: string; empty: boolean; leftOut?: boolean; sheets?: { count: number; read: number; rowsCut: number; cellsCut: number } }

/** Office's caps on top of unpackCaps: sheets read, rows kept a sheet and columns kept a row. */
export const officeCaps = { sheets: 20, rows: 2000, columns: 100 } as const;

const utf8 = new TextDecoder("utf-8", { fatal: false });

const named = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" } as Record<string, string>;
/** XML text with its five named entities and numeric references decoded; any other entity stays as written. */
function decode(text: string): string {
  return text.replace(/&(#x[0-9A-Fa-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/g, (whole, name: string) => {
    if (name.startsWith("#")) {
      const point = name.startsWith("#x") ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : whole;
    }
    return named[name] ?? whole;
  });
}

/** The parts of one document and the bytes its parts may still unpack to. */
interface Parts { entries: Packed[]; left: number }

/** The XML of one part of the document, by its path in the zip; undefined when the document has no such part. */
function part(parts: Parts, path: string): string | undefined {
  const found = parts.entries.find((entry) => entry.path === path || entry.path === `/${path}`);
  if (found === undefined) return undefined;
  if (parts.left <= 0) throw new TooLarge();
  const bytes = found.unpack(Math.min(maxTextFileBytes, parts.left));
  parts.left -= bytes.length;
  return utf8.decode(bytes);
}

const partsOf = (bytes: Uint8Array): Parts => ({ entries: zipEntries(bytes), left: unpackCaps.bytes });

/** One piece of XML: a tag by its name and attribute text, or text between tags. */
type Token = { tag: string; attributes: string; closing: boolean; empty: boolean } | { text: string };

/**
 * The tags and text of XML in order, found with indexOf so the work is
 * linear in the XML's length whatever it holds. A comment, processing
 * instruction or declaration is skipped; CDATA is text. At the first tag,
 * comment or CDATA section left open, the rest is not read.
 */
export function* xmlTokens(xml: string): Generator<Token> {
  let at = 0;
  while (at < xml.length) {
    const open = xml.indexOf("<", at);
    if (open < 0) { yield { text: decode(xml.slice(at)) }; return; }
    if (open > at) yield { text: decode(xml.slice(at, open)) };
    const ends = (marker: string, from: number) => { const end = xml.indexOf(marker, from); return end < 0 ? undefined : end; };
    if (xml.startsWith("<![CDATA[", open)) {
      const end = ends("]]>", open + 9);
      if (end === undefined) return;
      yield { text: xml.slice(open + 9, end) };
      at = end + 3;
      continue;
    }
    if (xml.startsWith("<!--", open)) {
      const end = ends("-->", open + 4);
      if (end === undefined) return;
      at = end + 3;
      continue;
    }
    const close = ends(">", open + 1);
    if (close === undefined) return;
    at = close + 1;
    const inner = xml.slice(open + 1, close);
    if (inner.startsWith("?") || inner.startsWith("!")) continue;
    const closing = inner.startsWith("/");
    const empty = inner.endsWith("/");
    const body = inner.slice(closing ? 1 : 0, empty ? -1 : undefined);
    const space = body.search(/[\s]/);
    yield { tag: space < 0 ? body : body.slice(0, space), attributes: space < 0 ? "" : body.slice(space), closing, empty };
  }
}

/** Text built from parts, so editing its end does not copy all of it. */
class Text {
  private parts: string[] = [];
  length = 0;
  add(part: string): void { this.parts.push(part); this.length += part.length; }
  /** Where the text ends now, to trim back to no further than this later. */
  mark(): number { return this.parts.length; }
  /** Drops trailing whitespace, across parts, but none before `from`. Native trimEnd, so it is linear. */
  trimEnd(from = 0): void {
    while (this.parts.length > from) {
      const last = this.parts.pop() ?? "";
      const kept = last.trimEnd();
      this.length -= last.length - kept.length;
      if (kept !== "") { this.parts.push(kept); return; }
    }
  }
  /** Drops every part from `from` on, as a paragraph left out whole. */
  drop(from: number): void {
    while (this.parts.length > from) this.length -= (this.parts.pop() ?? "").length;
  }
  /** Drops one trailing tab, as a row's last cell leaves. */
  dropTab(): void {
    const last = this.parts.at(-1);
    if (last?.endsWith("\t") !== true) return;
    this.parts[this.parts.length - 1] = last.slice(0, -1);
    this.length -= 1;
  }
  toString(): string { return this.parts.join(""); }
}

/** The text of a Word file's body: paragraphs on their own lines, a table's rows on their own lines with cells split by tabs. */
export function docxText(bytes: Uint8Array): OfficeText {
  const xml = part(partsOf(bytes), "word/document.xml");
  if (xml === undefined) throw new Unreadable("it is not a Word document: it has no word/document.xml");
  const text = new Text();
  let inText = false;
  // Inside a table cell, a paragraph ends with a space, so the row stays on one line.
  let cells = 0;
  // Where the open cell's text starts: closing it trims only its own text, so an empty cell keeps its column.
  const cellStarts: number[] = [];
  // Where the paragraph or row being read starts. Past docText the read stops at the next paragraph or row end; one
  // that would pass twice docText is dropped whole from here, never cut.
  let unit = text.mark();
  let leftOut = false;
  for (const token of xmlTokens(xml)) {
    if (text.length > 2 * unpackCaps.docText) { text.drop(unit); leftOut = true; break; }
    if ("text" in token) { if (inText) text.add(token.text); continue; }
    const { tag, closing, empty } = token;
    if (tag === "w:t") inText = !closing && !empty;
    else if (tag === "w:tc" && !empty) {
      cells += closing ? -1 : 1;
      if (closing) { text.trimEnd(cellStarts.pop() ?? text.mark()); text.add("\t"); }
      else cellStarts.push(text.mark());
    }
    else if (closing && tag === "w:tr") { text.dropTab(); text.add("\n"); }
    else if (closing && tag === "w:p") text.add(cells > 0 ? " " : "\n");
    else if (empty && tag === "w:p") text.add(cells > 0 ? " " : "\n");
    else if (!closing && tag === "w:tab") text.add("\t");
    else if (!closing && (tag === "w:br" || tag === "w:cr")) text.add(cells > 0 ? " " : "\n");
    if ((tag === "w:p" && (closing || empty)) || (tag === "w:tr" && closing)) {
      if (text.length > unpackCaps.docText) break;
      unit = text.mark();
    }
  }
  if (!leftOut && text.length > 2 * unpackCaps.docText) { text.drop(unit); leftOut = true; }
  const body = text.toString();
  return { text: body, empty: body.trim() === "", ...(leftOut ? { leftOut } : {}) };
}

/** The value of an attribute in a tag's attribute text. */
function attribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  const value = match === null ? undefined : match[1] ?? match[2];
  return value === undefined ? undefined : decode(value);
}

/** A cell reference's column, from 0: A is 0, AA is 26. */
function column(reference: string | undefined): number | undefined {
  const letters = /^([A-Z]{1,3})\d/.exec(reference ?? "")?.[1];
  if (letters === undefined) return undefined;
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

/** Each element of a tag in the XML, by its attributes. */
function* elements(xml: string, name: string): Generator<string> {
  for (const token of xmlTokens(xml)) if ("tag" in token && token.tag === name && !token.closing) yield token.attributes;
}

/** A cell's value on one line: tabs and line breaks become spaces, as they would split the row. */
const oneLine = (value: string) => value.replace(/[\t\r\n]+/g, " ");

/** The shared strings: each <si>'s <t> text on one line, phonetic runs left out. */
function sharedStrings(xml: string): string[] {
  const out: string[] = [];
  let current: string[] | undefined;
  let inText = false;
  let phonetic = 0;
  for (const token of xmlTokens(xml)) {
    if ("text" in token) { if (current !== undefined && inText && phonetic === 0) current.push(token.text); continue; }
    if (token.tag === "si") {
      if (token.empty) out.push("");
      // Made one line once here, so a string many cells share is not made again for each.
      else if (token.closing) { out.push(oneLine((current ?? []).join(""))); current = undefined; }
      else current = [];
    } else if (token.tag === "t") inText = !token.closing && !token.empty;
    else if (token.tag === "rPh" && !token.empty) phonetic += token.closing ? -1 : 1;
  }
  return out;
}

/**
 * The cell values of an Excel file, sheet by sheet: each row as its number
 * and its values split by tabs, a formula as the value it last had. Dates
 * stay the numbers Excel stores. At most officeCaps.sheets sheets,
 * officeCaps.rows rows a sheet and officeCaps.columns columns a row.
 */
export function xlsxText(bytes: Uint8Array, deadline: number): OfficeText {
  const entries = partsOf(bytes);
  const workbook = part(entries, "xl/workbook.xml");
  if (workbook === undefined) throw new Unreadable("it is not an Excel workbook: it has no xl/workbook.xml");
  const relations = new Map([...elements(part(entries, "xl/_rels/workbook.xml.rels") ?? "", "Relationship")].map((attributes) => [attribute(attributes, "Id") ?? "", attribute(attributes, "Target") ?? ""]));
  const shared = sharedStrings(part(entries, "xl/sharedStrings.xml") ?? "");
  const sheets = [...elements(workbook, "sheet")].map((attributes) => ({ name: attribute(attributes, "name") ?? "", id: attribute(attributes, "r:id") ?? "" }));
  const text = new Text();
  let read = 0;
  let rowsCut = 0;
  let cellsCut = 0;
  let anyRow = false;
  for (const sheet of sheets.slice(0, officeCaps.sheets)) {
    if (text.length > unpackCaps.docText || Date.now() > deadline) break;
    const target = relations.get(sheet.id) ?? "";
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
    const xml = part(entries, path);
    read += 1;
    text.add(`[sheet ${String(read)}: ${sheet.name}]\n`);
    if (xml === undefined) continue;
    let rows = 0;
    // A row past the caps is only counted; a row whose cells would pass the text left is dropped and counted, never joined.
    // `next` is the column a cell without a reference takes: the one after the furthest cell so far, empty or not.
    let row: { number: string | undefined; cells: string[]; next: number; length: number; skip: boolean; over: boolean; any: boolean } | undefined;
    let cell: { at: number; type: string | undefined; value: string[]; inline: string[] } | undefined;
    let into: "v" | "t" | undefined;
    for (const token of xmlTokens(xml)) {
      if ("text" in token) {
        if (cell !== undefined && into === "v") cell.value.push(token.text);
        else if (cell !== undefined && into === "t") cell.inline.push(token.text);
        continue;
      }
      const { tag, attributes, closing, empty } = token;
      if (tag === "row") {
        if (!closing) row = { number: attribute(attributes, "r"), cells: [], next: 0, length: 0, skip: rows >= officeCaps.rows || text.length > unpackCaps.docText, over: false, any: false };
        if (closing || empty) {
          if (row?.any === true) {
            if (row.skip || row.over) rowsCut += 1;
            else { rows += 1; anyRow = true; text.add(`${row.number ?? String(rows)}: ${row.cells.join("\t")}\n`); }
          }
          row = undefined;
        }
      } else if (tag === "c" && row !== undefined) {
        if (!closing) cell = { at: column(attribute(attributes, "r")) ?? row.next, type: attribute(attributes, "t"), value: [], inline: [] };
        if ((closing || empty) && cell !== undefined) {
          const finished = cell;
          cell = undefined;
          // Only forward: a reference back to an earlier column must not let a later cell overwrite a kept value.
          row.next = Math.max(row.next, finished.at + 1);
          const raw = finished.value.join("");
          // Past the caps, only whether the row held anything matters: a shared string is looked up, not made again.
          if (row.skip || row.over) {
            row.any ||= finished.type === "s" ? (shared[Number(raw)] ?? "") !== "" : finished.type === "inlineStr" ? finished.inline.some((part) => part !== "") : raw !== "";
            continue;
          }
          const value = finished.type === "s" ? shared[Number(raw)] ?? ""
            : finished.type === "inlineStr" ? oneLine(finished.inline.join(""))
            : finished.type === "b" ? (raw === "" ? "" : raw === "1" ? "TRUE" : "FALSE")
            : oneLine(raw);
          if (value === "") continue;
          if (finished.at >= officeCaps.columns) { cellsCut += 1; continue; }
          row.any = true;
          // The row's text so far, its tabs and this value: past what the document may still hold, the row is dropped.
          row.length += value.length + Math.max(0, finished.at - row.cells.length) + 1;
          if (text.length + row.length > unpackCaps.docText) { row.over = true; row.cells = []; continue; }
          while (row.cells.length < finished.at) row.cells.push("");
          row.cells[finished.at] = value;
        }
      } else if (tag === "v" || tag === "t") into = closing || empty ? undefined : tag;
    }
    text.add("\n");
  }
  return { text: text.toString(), empty: !anyRow, sheets: { count: sheets.length, read, rowsCut, cellsCut } };
}
