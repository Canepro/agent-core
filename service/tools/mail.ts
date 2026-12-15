import { createRequire } from "node:module";
import type MsgReaderClass from "@kenjiuno/msgreader";
import PostalMime from "postal-mime";
import { type Packed, TooLarge, Unreadable } from "./archive.ts";
import { unpackCaps } from "./files.ts";

// An email a customer forwarded, as an .eml (MIME) or Outlook .msg file,
// read as a container: its first entry is the message itself, the headers
// that say who wrote to whom and when and the body as text, and the files
// attached to it follow, read by the same rules as an archive's. Addresses
// in the headers are redacted with the rest of the text. Nothing in a
// message is fetched, rendered or run: an HTML body becomes plain text here.

// msgreader is CommonJS with its class as exports.default, which Node's ESM import does not unwrap.
const MsgReader = (createRequire(import.meta.url)("@kenjiuno/msgreader") as { default: typeof MsgReaderClass }).default;

type Address = NonNullable<Awaited<ReturnType<typeof PostalMime.parse>>["from"]>;

/** Addresses as a header shows them, decoded: "Name <address>", a group's members in turn. */
function addresses(list: Address[]): string {
  return list.flatMap((item) => item.group ?? [item]).map((mailbox) => mailbox.name === "" ? mailbox.address : `${mailbox.name} <${mailbox.address}>`).join(", ");
}

const utf8 = new TextEncoder();
const entity: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };

const breaks = new Set(["p", "div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6"]);
const hidden = new Set(["script", "style", "head"]);

/**
 * An HTML body as plain text: no script, style or head, block ends as line
 * breaks, entities decoded. Tags are found with indexOf, so the work is
 * linear in the HTML's length; at the first tag or comment left open, the
 * rest is dropped.
 */
export function htmlText(html: string): string {
  // ASCII-only case folding keeps every offset: toLowerCase can change a string's length (İ becomes two units).
  const lower = html.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  const out: string[] = [];
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) { out.push(html.slice(at)); break; }
    out.push(html.slice(at, open));
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    const close = html.indexOf(">", open + 1);
    if (close < 0) break;
    at = close + 1;
    const closing = html[open + 1] === "/";
    const name = /^\/?([a-z][a-z0-9]{0,9})/.exec(lower.slice(open + 1, Math.min(close, open + 13)))?.[1] ?? "";
    if (!closing && hidden.has(name)) {
      const end = lower.indexOf(`</${name}`, at);
      const after = end < 0 ? -1 : html.indexOf(">", end);
      if (after < 0) break;
      at = after + 1;
    } else if (name === "br" || (closing && breaks.has(name))) out.push("\n");
    else if (closing && (name === "td" || name === "th")) out.push("\t");
  }
  const text = out.join("").replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, entityName: string) => {
    if (!entityName.startsWith("#")) return entity[entityName.toLowerCase()] ?? whole;
    const point = entityName[1]?.toLowerCase() === "x" ? Number.parseInt(entityName.slice(2), 16) : Number.parseInt(entityName.slice(1), 10);
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : whole;
  });
  return text.split("\n").map((line) => line.trimEnd()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A message's entries and the bytes decoding it made, which the caller counts against the archive's cap. */
export interface MailEntries { entries: Packed[]; decoded: number }

/** Bytes already made and counted: an entry that is only ever whole, refused past its cap rather than cut. */
function made(path: string, bytes: Uint8Array): Packed {
  return { path, inflates: false, unpack: (most) => { if (bytes.length > most) throw new TooLarge(); return bytes; } };
}

/** The message's own entry: its headers and its body as text. */
function messageEntry(headers: [string, string][], body: string): Packed {
  const text = `${headers.filter(([, value]) => value !== "").map(([name, value]) => `${name}: ${value.replace(/[\r\n]+/g, " ")}`).join("\n")}\n\n${body}\n`;
  return made("message.txt", utf8.encode(text));
}

/** The first body with text in it: the plain one, else the HTML one as plain text; undefined when neither has any. */
function readable(plain: string | undefined, html: string | undefined): string | undefined {
  if (plain !== undefined && plain.trim() !== "") return plain;
  const text = html === undefined ? "" : htmlText(html);
  return text.trim() === "" ? undefined : text;
}

/** What a message whose only body is RTF says instead; RTF is not read. */
const rtfOnly = "[The body of this message is in RTF, which is not read. Ask for the message as .eml, PDF or plain text.]";

/** A file name an attachment can be listed by: without a path, and named when it has none. */
const fileName = (name: string | null | undefined, index: number, fallback: string) => (name ?? "").replace(/^.*[\\/]/, "").trim() || `attachment-${String(index + 1)}${fallback}`;

/** Whether text starts like an RFC 5322 message: a header line. */
export const looksLikeMail = (bytes: Uint8Array) => /^[\x21-\x39\x3b-\x7e]{1,76}:/.test(new TextDecoder("latin1").decode(bytes.subarray(0, 80)));

/**
 * The entries of an .eml message: the message, then its attachments,
 * attached messages as .eml files. Postal-mime decodes every part at once,
 * so all of it counts, a refused attachment's too, and a message that
 * decodes to more than `room` is refused.
 */
export async function emlEntries(bytes: Uint8Array, room: number): Promise<MailEntries> {
  let email;
  try {
    email = await PostalMime.parse(bytes, { attachmentEncoding: "arraybuffer", rfc822Attachments: true, maxPartCount: unpackCaps.entries, maxNestingDepth: 20, maxHeadersSize: 1024 * 1024 });
  } catch {
    throw new Unreadable("the message is damaged");
  }
  const body = readable(email.text, email.html) ?? "";
  const headers: [string, string][] = [["From", addresses(email.from === undefined ? [] : [email.from])], ["To", addresses(email.to ?? [])], ["Cc", addresses(email.cc ?? [])], ["Date", email.date ?? ""], ["Subject", email.subject ?? ""]];
  const entries = [
    messageEntry(headers, body),
    ...email.attachments.map((item, index) => {
      const content = typeof item.content === "string" ? utf8.encode(item.content) : new Uint8Array(item.content instanceof ArrayBuffer ? item.content : item.content.buffer.slice(item.content.byteOffset, item.content.byteOffset + item.content.byteLength));
      return made(fileName(item.filename, index, item.mimeType === "message/rfc822" ? ".eml" : ""), content);
    }),
  ];
  // The decoded bodies count as they were, before one is chosen and its HTML stripped.
  const decoded = entries.reduce((sum, entry) => sum + entry.unpack(Number.POSITIVE_INFINITY).length, 0) + Buffer.byteLength(email.text ?? "") + Buffer.byteLength(email.html ?? "");
  if (decoded > room) throw new TooLarge();
  return { entries, decoded };
}

/**
 * The entries of an Outlook .msg message: the message, then its
 * attachments, each decoded only when it is read and counted then. The
 * message text counts at once. An Outlook message attached inside it is
 * not read.
 */
export function msgEntries(bytes: Uint8Array, room: number): MailEntries {
  let reader: MsgReaderClass;
  let data: ReturnType<MsgReaderClass["getFileData"]>;
  try {
    reader = new MsgReader(new Uint8Array(bytes).buffer);
    data = reader.getFileData();
  } catch {
    throw new Unreadable("the message is damaged");
  }
  if (typeof data.error === "string") throw new Unreadable("it is not an Outlook message");
  const people = (type: string) => (data.recipients ?? []).filter((person) => (person.recipType ?? "to") === type).map((person) => [person.name, person.email ?? person.smtpAddress].filter(Boolean).join(" ")).join(", ");
  const headers: [string, string][] = [
    ["From", [data.senderName, data.senderEmail ?? data.senderSmtpAddress].filter(Boolean).join(" ")],
    ["To", people("to")],
    ["Cc", people("cc")],
    ["Date", data.messageDeliveryTime ?? data.clientSubmitTime ?? data.creationTime ?? ""],
    ["Subject", data.subject ?? ""],
  ];
  const html = data.bodyHtml ?? (data.html === undefined ? undefined : new TextDecoder().decode(data.html));
  const body = readable(data.body, html) ?? (data.compressedRtf !== undefined ? rtfOnly : "");
  const files = (data.attachments ?? []).map((item, index): Packed => {
    const name = fileName(item.fileName ?? item.fileNameShort, index, "");
    if (item.innerMsgContent === true) return { path: `${name.replace(/\.msg$/i, "")}.msg`, inflates: false, unpack: () => { throw new Unreadable("an Outlook message inside a message is not read"); } };
    return { path: name, inflates: true, unpack: (most) => {
      let content: Uint8Array;
      try {
        content = reader.getAttachment(item).content;
      } catch {
        throw new Unreadable("the attachment is damaged");
      }
      if (content.length > most) throw new TooLarge();
      return content;
    } };
  });
  const message = messageEntry(headers, body);
  const decoded = message.unpack(Number.POSITIVE_INFINITY).length + Buffer.byteLength(data.body ?? "") + Buffer.byteLength(html ?? "");
  if (decoded > room) throw new TooLarge();
  return { entries: [message, ...files], decoded };
}
