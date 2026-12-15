// One shared secret-shape detector and redactor (Step 3 §6 & ADR 0053).
// Used by seat record validation (service/seats/record.ts), the pre-cut source
// boundary (service/tools/source-text.ts), the post-tool pass and the prompt
// pass (service/tools/visible.ts), so the rule list never drifts.
//
// Every rule runs in time linear in its input: each pattern starts only where a
// key, scheme or prefix can start, and its own repetitions are bounded, since
// one unbroken 10 MiB run overflows the regular-expression engine's stack. A
// credential longer than a pattern's bound is still taken whole: after the
// pattern matches, a plain loop (runEnd, valueAt) reads the rest of the same
// value, and the scan resumes past it, so no tail of a credential is left to be
// judged alone. A match that spans line breaks is replaced by one marker and
// then the original breaks alone, so line numbers stay those of the source
// (ADR 0035, amendment for the pre-cut boundary) and the text never grows by
// more than one marker a match, however many of its lines are empty or short.

export const redactedSecret = "[redacted_secret]";
/** What modelVisible writes for an email address (visible.ts); defined here so the cut rule below knows both markers. */
export const redactedEmail = "[redacted_email]";
/** The markers a cut never splits. Each starts with its only "[", so no two overlap and at most one holds a given edge. */
const cutMarkers = [redactedSecret, redactedEmail] as const;
const longestMarker = Math.max(...cutMarkers.map((kind) => kind.length));

// Strip zero-width/invisible formatting characters inserted inside ASCII token/header/URL runs
// (without touching ZWJ sequences inside emoji).
const invisibleInsideAsciiRe = /(?<=[A-Za-z0-9._~+/=:-])[\u00AD\u200B-\u200D\u2060\uFEFF]{1,64}(?=[A-Za-z0-9._~+/=:-])/g;

/**
 * The text as the shape rules read it: NFC, with invisible characters inside ASCII runs removed. A registered value
 * split by an invisible character, or written in another Unicode form, is whole again here, so the pre-cut boundary
 * (source-text.ts) checks registered values in this text as well as in the original.
 */
export function shapeNormal(input: string): string {
  return input.normalize("NFC").replace(invisibleInsideAsciiRe, "");
}

/**
 * A private key block's armour lines; PGP's ends in BLOCK. Sticky: each is tried only where a `-----BEGIN ` or
 * `-----END ` starts, and its match never leaves that line.
 */
const keyBeginRe = /-----BEGIN [A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----/y;
const keyEndRe = /-----END [A-Z0-9 ]{0,64}PRIVATE KEY(?: BLOCK)?-----/y;
/** The most lines a key block takes past its armour line: to the other armour line, or on its open side. */
const maxKeyLines = 256;

/** Rocket.Chat's `X-Auth-Token` header name and separator; the value is read by valueAt. */
const rcAuthTokenHeaderRe = /(?:"X-Auth-Token"|'X-Auth-Token'|\bX-Auth-Token)[ \t]{0,64}[:=][ \t]{0,64}/gi;
// Bearer tokens: token values that carry at least one digit, uppercase letter, or token symbol (or are >= 24
// chars), so plain English prose like "Bearer authentication" does not false-positive. The token is read by runEnd.
const bearerRe = /\bBearer[ \t]{1,64}(?=[A-Za-z0-9._~+/=-])/gi;
const webhookUrlRe = /https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows)\/[A-Za-z0-9/_-]{1,1024}|(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{1,32}\/[A-Za-z0-9_-]{1,1024}|[^\s/]{1,256}\/hooks\/[A-Za-z0-9]{10,256}\/[A-Za-z0-9_-]{16,1024})/gi;
/** Where an http(s) URL starts; the rest of it is read by runEnd. */
const httpUrlRe = /https?:\/\//gi;
// Any URL whose userinfo holds a password (postgres://, mongodb+srv://, redis://:pw@, amqp://, ldap://, smtp://,
// https://): the userinfo is replaced and the host, port and path stay. A username with no password is kept. The
// pattern finds the scheme; the authority after it is read whole by runEnd, however long its userinfo is.
const schemeRe = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{1,31}:\/\//g;
const urlQuerySecretRe = /[?&;#](?:access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|client[_-]?secret|private[_-]?token|session[_-]?id|x-amz-(?:signature|security-token|credential)|x-goog-(?:signature|credential)|token|secret|password|passwd|pwd|sig|signature|key|auth|sas|jwt|pat)=/gi;

/**
 * A secret key name: a run of letters and digits in segments joined by `_`, `.`
 * or `-`, whose end is a secret word. The word must end the key, so
 * `max_tokens` and `token_count` are not secret keys; `DB_PASSWORD`,
 * `GITHUB_TOKEN`, `aws_secret_access_key`, `clientSecret` and `AccountKey` are.
 * Segments and their count are bounded, so a long run costs a bounded scan
 * from its start only.
 */
const secretWord = String.raw`(?:password|passwd|pwd|secret|token|credentials?|api[_.-]?key|access[_.-]?key|private[_.-]?key|account[_.-]?key|shared[_.-]?access[_.-]?(?:key|signature))`;
const secretKey = String.raw`(?:[A-Za-z0-9]{1,64}[_.-]){0,8}[A-Za-z0-9]{0,64}?${secretWord}`;
const secretKeyNameRe = new RegExp(String.raw`^${secretKey}$`, "i");
// A key, an optional closing quote (JSON and YAML quote their keys), then `:` or `=` on the same line. Its value, of
// at least four characters, is read by valueAt, which steps over escaped quotes, so a quoted value is taken whole.
const secretPairRe = new RegExp(String.raw`(?<![A-Za-z0-9_.-])(${secretKey})(["']?[ \t]{0,64}[:=][ \t]{0,64})`, "gi");
/**
 * Values that explain a setting rather than hold one: an environment or template reference, a placeholder, a flag, a
 * mask. A bare `$NAME` or `$(NAME)` is a reference only when NAME is an environment variable's upper-case name, and a
 * `${...}` or `<...>` only when it closes, so `$ecretPassw0rd`, `${s3cr3tValue` and `<Tr0ub4dor&3` are values.
 */
const envReferenceRe = /^(?:\$\{[^}]*\}|\$[A-Z_][A-Z0-9_]*|\$\([A-Z_][A-Z0-9_]*\))$/;
const placeholderRe = /^(?:%[A-Za-z_][A-Za-z0-9_]*%|\{\{.*\}\}|\{%.*%\}|<[^<>]*>|true|false|null|none|nil|undefined|\*+|x+)$/i;

// A prefixed key: its prefix and at least its shortest length; runEnd reads the rest of the key, past any bound.
const keyPrefixRe = /\b(?:sk-(?:proj-|live-|test-|ant-|or-v1-)?[A-Za-z0-9_-]{16,1024}|[sr]k_(?:live|test)_[A-Za-z0-9]{16,1024}|gh[pousr]_[A-Za-z0-9]{20,1024}|github_pat_[A-Za-z0-9_]{20,1024}|xox[baprs]-[A-Za-z0-9-]{16,1024}|xapp-[A-Za-z0-9-]{16,1024}|AIza[0-9A-Za-z_-]{20,1024}|ya29\.[A-Za-z0-9_-]{20,1024}|glpat-[A-Za-z0-9_-]{16,1024}|glsa_[A-Za-z0-9_]{20,1024}|glc_[A-Za-z0-9+/=_-]{20,1024}|npm_[A-Za-z0-9]{20,1024}|ATATT[A-Za-z0-9_=-]{20,1024})/g;
const cloudAccessKeyRe = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
/** Where a JWT can start; its three parts are read by runEnd. */
const jwtStartRe = /\beyJ/g;
// Either where an http(s) URL starts (already scanned for webhooks, userinfo and query secrets above, so it is
// skipped to its first comma, semicolon or bar, past which a CSV field is judged) or the first 48 characters of a
// base64url run, whose rest runEnd reads before it is judged.
const urlOrBase64UrlRunRe = /(https?:\/\/)|([A-Za-z0-9_-]{48})/g;

/** JavaScript's `\s`, as a test of one UTF-16 code unit. */
function isSpace(code: number): boolean {
  return (code >= 0x09 && code <= 0x0d) || code === 0x20 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}
/** A test of one code unit: one of these ASCII characters. */
function oneOf(characters: string): (code: number) => boolean {
  const table = new Uint8Array(128);
  for (const character of characters) table[character.charCodeAt(0)] = 1;
  return (code) => code < 128 && table[code] === 1;
}
/** A test of one code unit: neither white space nor one of these ASCII characters. */
function noneOf(characters: string): (code: number) => boolean {
  const excluded = oneOf(characters);
  return (code) => !isSpace(code) && !excluded(code);
}
const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const tokenCharacter = oneOf(`${letters}._~+/=-`);
const base64UrlCharacter = oneOf(`${letters}_-`);
const prefixedKeyCharacter = oneOf(`${letters}_+/=-`);
const webhookCharacter = oneOf(`${letters}/_-`);
const urlCharacter = noneOf("\"'<>");
/** Where the 48-run rule stops skipping a URL: also at a comma, semicolon or bar, so a CSV field after a URL is judged. */
const urlRunCharacter = noneOf("\"'<>,;|");
const authorityCharacter = noneOf("/?#\"'<>");
const queryValueCharacter = noneOf("&#\"'<>),;");
const unquotedValueCharacter = noneOf("\"'`,;");
/** Inside a URL, `&` and `#` end a query value too. */
const urlValueCharacter = noneOf("\"'`,;&#");
const keyBodyCharacter = oneOf(`${letters}+/=`);
const keyFieldCharacter = oneOf(`${letters}-`);
const isLetter = oneOf(letters.slice(0, 52));
const isBlank = (code: number) => code === 0x20 || code === 0x09;
const isLineBreak = (code: number) => code === 0x0a || code === 0x0d;

/** Where the run that `accepts` starting at `from` ends: one pass, never past the text. */
function runEnd(text: string, from: number, accepts: (code: number) => boolean): number {
  let end = from;
  while (end < text.length && accepts(text.charCodeAt(end))) end += 1;
  return end;
}

/** A replacement: the span from the match's start to `end`, which may lie past the match, becomes `out`. */
interface Span { end: number; out: string }

/**
 * Each match of the global `pattern`, handed to `edit`, which says where the span it replaces ends and what replaces
 * it, or undefined to keep the match. The scan resumes past the span, so a run `edit` read past the match is read
 * once: the pass stays linear in its input.
 */
function replaceSpans(text: string, pattern: RegExp, edit: (match: RegExpExecArray) => Span | undefined): string {
  pattern.lastIndex = 0;
  let out = "";
  let last = 0;
  let changed = false;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const span = edit(match);
    const end = span === undefined ? match.index + match[0].length : span.end;
    if (span !== undefined) {
      out += text.slice(last, match.index) + span.out;
      last = span.end;
      changed = true;
    }
    pattern.lastIndex = Math.max(end, match.index + 1);
  }
  return changed ? out + text.slice(last) : text;
}

/** A value after a key and its separator: where it ends, its quote, and whether that quote closed it. */
interface Value { end: number; quote: "" | "\"" | "'"; closed: boolean }

/**
 * The value starting at `at`, of at least four characters, or undefined. A quoted value runs to its closing quote,
 * stepping over a backslash and the character after it (`\"`, `\\`) and over a doubled single quote (YAML's `''`);
 * with no closing quote it runs to the end of its line. An unquoted value runs to white space, a quote, a comma or
 * a semicolon. One pass over the value's characters, however long it is.
 */
function valueAt(text: string, at: number, inUrl = false): Value | undefined {
  const quote = text.charAt(at);
  if (quote === "\"" || quote === "'") {
    let end = at + 1;
    while (end < text.length) {
      const character = text.charAt(end);
      if (character === "\r" || character === "\n") break;
      if (character === "\\" && end + 1 < text.length && text.charAt(end + 1) !== "\r" && text.charAt(end + 1) !== "\n") { end += 2; continue; }
      if (character === quote) {
        if (quote === "'" && text.charAt(end + 1) === "'") { end += 2; continue; }
        return end - at - 1 >= 4 ? { end: end + 1, quote, closed: true } : undefined;
      }
      end += 1;
    }
    return end - at - 1 >= 4 ? { end, quote, closed: false } : undefined;
  }
  const end = runEnd(text, at, inUrl ? urlValueCharacter : unquotedValueCharacter);
  return end - at >= 4 ? { end, quote: "", closed: false } : undefined;
}

/**
 * Where a `<...>` or `${...}` reference starting at `at` ends, past its closer on the same line within 256 characters
 * and before the end of a value, or undefined. A reference may hold spaces (`<your token>`), which end an unquoted
 * value, so the pair rule reads it whole before it asks whether it is a placeholder.
 */
function referenceEnd(text: string, at: number): number | undefined {
  const closer = text.charCodeAt(at) === 0x3c ? 0x3e : text.startsWith("${", at) ? 0x7d : undefined;
  if (closer === undefined) return undefined;
  for (let end = at + 1; end < text.length && end - at <= 256; end += 1) {
    const code = text.charCodeAt(end);
    if (code === closer) return end + 1 === text.length || !unquotedValueCharacter(text.charCodeAt(end + 1)) ? end + 1 : undefined;
    if (isLineBreak(code) || code === 0x3c) return undefined;
  }
  return undefined;
}

/** The [start, end) spans of the http(s) URLs in the text, in order, as the URL rules read them. */
function urlSpans(text: string): number[] {
  const spans: number[] = [];
  httpUrlRe.lastIndex = 0;
  for (let match = httpUrlRe.exec(text); match !== null; match = httpUrlRe.exec(text)) {
    const end = runEnd(text, match.index + match[0].length, urlCharacter);
    spans.push(match.index, end);
    httpUrlRe.lastIndex = Math.max(end, match.index + 1);
  }
  return spans;
}

function isBearerSecret(token: string): boolean {
  if (token === redactedSecret) return false;
  // The full stop that ends a sentence ("Bearer authentication.") is no part of a token.
  const core = token.replace(/\.+$/, "");
  if (core.length >= 24) return true;
  return core.length >= 12 && /[0-9A-Z._~+/=-]/.test(core);
}

function isMixedBase64UrlToken(token: string): boolean {
  return /[A-Z]/.test(token) && /[a-z]/.test(token) && /[0-9]/.test(token);
}

/** Whether a key, of a JSON field or a `key: value` line, names a secret (see secretKey). */
export function isSecretKeyName(key: string): boolean {
  return key.length <= 128 && secretKeyNameRe.test(key);
}

/**
 * A value this redactor wholly masked: markers only, with at most line breaks between and around them, written as
 * they are or escaped (`\n`) as JSON writes a key block's lines. Any other character beside a marker is not masked.
 */
const maskedRe = /^(?:\\[rn]|[\r\n])*\[redacted_secret\](?:\[redacted_secret\]|\\[rn]|[\r\n])*$/;

/**
 * Whether a value only explains a setting: `${DB_PASSWORD}`, `<your token>`, `true`, `null`, `****`, or a value
 * that is wholly markers. A marker with other text beside it (`[redacted_secret]tail`) is not a placeholder: the
 * text beside it may be the rest of a secret.
 */
export function isPlaceholderValue(value: string): boolean {
  const bare = value.trim().replace(/^(["'])(.*)\1$/s, "$2");
  return maskedRe.test(bare) || envReferenceRe.test(bare) || placeholderRe.test(bare);
}

/**
 * The edge `at` of a cut moved out of a `[redacted_secret]` or `[redacted_email]` marker it would split: back to its
 * start, or with `forward` to its end. An edge already at a marker's start or end is left where it is. As `at` grows
 * the result never shrinks, so a binary search over cut lengths still holds.
 */
export function outsideMarker(text: string, at: number, forward: boolean): number {
  const from = Math.max(0, at - longestMarker + 1);
  // Only a marker starting before `at` and ending after it is split; markers never overlap, so at most one is.
  const near = text.slice(from, at);
  for (let found = near.indexOf("["); found >= 0; found = near.indexOf("[", found + 1)) {
    const start = from + found;
    for (const kind of cutMarkers) {
      if (start + kind.length > at && text.startsWith(kind, start)) return forward ? start + kind.length : start;
    }
  }
  return at;
}

/** One marker, then the match's own line breaks, so the lines after it keep their numbers. */
function markers(match: string): string {
  return redactedSecret + lineBreaks(match, 0, match.length);
}

/**
 * The `\r\n`, `\n` and `\r` breaks in text[from, to), in order and nothing between them: one pass, one flat string. A
 * span never ends inside a `\r\n`, since each caller's end is an armour line's end, a line's end or the text's end.
 */
function lineBreaks(text: string, from: number, to: number): string {
  const breaks: string[] = [];
  for (let at = lineEndAt(text, from, to); at < to; at = lineEndAt(text, at, to)) {
    const next = nextLineAt(text, at);
    breaks.push(text.slice(at, next));
    at = next;
  }
  return breaks.join("");
}

/** An armour line's match: where it starts and ends in the text. */
interface Armour { start: number; end: number }

/**
 * The first `armour` match at or after a position, found from the `head` its match starts with. Asked with positions
 * that never go back, it searches each stretch of the text once: an answer at or after the new position still holds.
 */
function armourFinder(text: string, head: string, armour: RegExp): (from: number) => Armour | undefined {
  let asked = -1;
  let found: Armour | undefined;
  return (from) => {
    if (asked >= 0 && from >= asked && (found === undefined || found.start >= from)) return found;
    asked = from;
    found = undefined;
    for (let at = text.indexOf(head, from); at >= 0; at = text.indexOf(head, at + 1)) {
      armour.lastIndex = at;
      const match = armour.exec(text);
      if (match !== null) {
        found = { start: at, end: at + match[0].length };
        break;
      }
    }
    return found;
  };
}

/** Where the line holding `at` ends (its line break, or the end of the text), looking no further than `limit`. */
function lineEndAt(text: string, at: number, limit = text.length): number {
  let end = at;
  while (end < limit && !isLineBreak(text.charCodeAt(end))) end += 1;
  return end;
}

/** Where the next line starts after a line that ends at `end`: past its `\r\n`, `\n` or `\r`. */
function nextLineAt(text: string, end: number): number {
  if (end >= text.length) return end;
  return text.charCodeAt(end) === 0x0d && text.charCodeAt(end + 1) === 0x0a ? end + 2 : end + 1;
}

/** Where the line holding `at` starts, or undefined when that line goes back past `floor` into text already masked. */
function lineStartAt(text: string, at: number, floor: number): number | undefined {
  let start = at;
  while (start > 0 && !isLineBreak(text.charCodeAt(start - 1))) {
    if (start <= floor) return undefined;
    start -= 1;
  }
  return start;
}

/** Where the spaces and tabs from `at` end, looking no further than `end`. */
function blanksEnd(text: string, at: number, end: number): number {
  let after = at;
  while (after < end && isBlank(text.charCodeAt(after))) after += 1;
  return after;
}

/** A line of only spaces and tabs, however long. */
function isBlankLine(text: string, start: number, end: number): boolean {
  return blanksEnd(text, start, end) === end;
}

/** A line of key body: spaces or tabs, at least four base64 characters, spaces or tabs, each run of any length. */
function isKeyBodyLine(text: string, start: number, end: number): boolean {
  const from = blanksEnd(text, start, end);
  let after = from;
  while (after < end && keyBodyCharacter(text.charCodeAt(after))) after += 1;
  return after - from >= 4 && blanksEnd(text, after, end) === end;
}

/** A line that opens with a PEM or PGP header field (`Proc-Type: 4,ENCRYPTED`, `Version: 1`), whatever follows. */
function isKeyHeaderField(text: string, start: number, end: number): boolean {
  let at = blanksEnd(text, start, end);
  if (at >= end || !isLetter(text.charCodeAt(at))) return false;
  const name = at;
  at += 1;
  while (at < end && at - name <= 40 && keyFieldCharacter(text.charCodeAt(at))) at += 1;
  return at + 1 < end && text.charCodeAt(at) === 0x3a && isBlank(text.charCodeAt(at + 1));
}

/**
 * Private key blocks, header or footer in view or not, each block replaced by
 * one marker followed by its own line breaks, so the text keeps its line count
 * and a block's output is never longer than the block. The scan finds
 * armour lines (`-----BEGIN ... PRIVATE KEY-----` or its END, PGP's
 * `PRIVATE KEY BLOCK` too) with indexOf, in the order they come, and reads
 * lines only beside them, so the cost is the text's length and the memory is
 * the blocks', never one entry for each line of the text.
 *
 * A BEGIN with its END on the same line, as JSON escapes a key, loses the span
 * between them. A BEGIN whose END follows within maxKeyLines lines, before
 * another BEGIN, loses every line from one to the other, whatever their shape
 * or length. Any other BEGIN takes the base64, header-field and blank lines
 * that follow it, at most maxKeyLines, without the blank lines at the end; a
 * footer with no header in view takes the base64 and blank lines before it, at
 * most maxKeyLines, never reaching back into text a block already took. The
 * text before the first armour and after the last one on its line stays.
 */
function redactKeyBlocks(text: string, found: () => void): string {
  if (!text.includes("PRIVATE KEY")) return text;
  const nextBegin = armourFinder(text, "-----BEGIN ", keyBeginRe);
  const nextEnd = armourFinder(text, "-----END ", keyEndRe);
  const chunks: string[] = [];
  // Text before `kept` is in chunks or masked; a footer never looks back past it.
  let kept = 0;
  /**
   * text[from, to) masked as one marker, then the line breaks it held and nothing else; the text before `from` kept.
   * The span always holds an armour line (at least 25 characters) and the marker is 17, so a block never grows.
   */
  const mask = (from: number, to: number) => {
    chunks.push(text.slice(kept, from), redactedSecret);
    const breaks = lineBreaks(text, from, to);
    if (breaks !== "") chunks.push(breaks);
    kept = to;
  };
  for (;;) {
    const begin = nextBegin(kept);
    const end = nextEnd(kept);
    if (begin === undefined && end === undefined) break;
    found();
    if (begin !== undefined && (end === undefined || begin.start < end.start)) {
      const close = nextEnd(begin.end);
      // The BEGIN line's break, looked for no further than the END.
      const lineEnd = lineEndAt(text, begin.end, close?.start);
      if (close?.start === lineEnd) {
        mask(begin.start, close.end);
        continue;
      }
      const after = nextBegin(begin.end);
      if (close !== undefined && (after === undefined || close.start < after.start)) {
        // The lines from the BEGIN line to the END line, counted no further than maxKeyLines.
        let lines = 0;
        for (let at = lineEnd; at < close.start && lines <= maxKeyLines; at = lineEndAt(text, nextLineAt(text, at), close.start)) lines += 1;
        if (lines <= maxKeyLines) {
          mask(begin.start, close.end);
          continue;
        }
      }
      let last = lineEnd;
      let headers = true;
      for (let lines = 1, at = lineEnd; lines <= maxKeyLines && at < text.length; lines += 1) {
        const start = nextLineAt(text, at);
        at = lineEndAt(text, start);
        if (isBlankLine(text, start, at)) continue;
        const body = isKeyBodyLine(text, start, at);
        if (!body && !(headers && isKeyHeaderField(text, start, at))) break;
        if (body) headers = false;
        last = at;
      }
      mask(begin.start, last);
      continue;
    }
    if (end === undefined) break;
    // A footer whose header is not in view: its own line, then the key body lines before it.
    let first = lineStartAt(text, end.start, kept) ?? kept;
    for (let lines = 1, start = first; lines <= maxKeyLines && start > kept; lines += 1) {
      const previousEnd = text.charCodeAt(start - 1) === 0x0a && start >= 2 && text.charCodeAt(start - 2) === 0x0d ? start - 2 : start - 1;
      if (previousEnd < kept) break;
      const previousStart = lineStartAt(text, previousEnd, kept);
      if (previousStart === undefined) break;
      start = previousStart;
      if (isBlankLine(text, previousStart, previousEnd)) continue;
      if (!isKeyBodyLine(text, previousStart, previousEnd)) break;
      first = previousStart;
    }
    mask(first, end.end);
  }
  if (chunks.length === 0) return text;
  chunks.push(text.slice(kept));
  return chunks.join("");
}

/**
 * Redacts secret-shaped strings to `[redacted_secret]` after NFC normalization (ADR 0053):
 * private key blocks (header, footer or neither in view), Rocket.Chat `X-Auth-Token` / PAT headers
 * (quoted or unquoted), `Bearer` tokens, webhook URLs, any URL whose userinfo holds a password,
 * query/fragment credential parameters, `key: value` and `key=value` pairs whose key names a secret
 * (environment, compound and quoted keys; placeholders kept), known provider/code-host prefixes, cloud
 * access key ids, JWTs, and >= 48-char mixed-case+digit base64url tokens (preserving safe URL paths, UUIDs,
 * 40-char commit hashes, and ordinary prose). Idempotent: redacting its own output finds nothing.
 */
export function redactSecretShapes(input: string): { text: string; count: number } {
  let count = 0;
  const replace = (match: string): string => {
    count += 1;
    return markers(match);
  };
  let text = shapeNormal(input);
  text = redactKeyBlocks(text, () => { count += 1; });
  // The header's name and its whole value go.
  text = replaceSpans(text, rcAuthTokenHeaderRe, (match) => {
    const value = valueAt(text, match.index + match[0].length);
    return value === undefined ? undefined : { end: value.end, out: replace(text.slice(match.index, value.end)) };
  });
  text = replaceSpans(text, bearerRe, (match) => {
    const end = runEnd(text, match.index + match[0].length, tokenCharacter);
    const token = text.slice(match.index + match[0].length, end);
    if (token.length < 12) return undefined;
    return { end, out: isBearerSecret(token) ? replace(text.slice(match.index, end)) : text.slice(match.index, end) };
  });
  text = replaceSpans(text, webhookUrlRe, (match) => {
    const end = runEnd(text, match.index + match[0].length, webhookCharacter);
    return { end, out: replace(text.slice(match.index, end)) };
  });
  if (text.includes("://")) {
    text = replaceSpans(text, schemeRe, (match) => {
      const start = match.index + match[0].length;
      const end = runEnd(text, start, authorityCharacter);
      // userinfo@host: the last @ ends the userinfo; its user part (to the first colon) holds no @, and a password follows.
      let at = -1;
      for (let index = end - 1; index >= start; index -= 1) if (text.charCodeAt(index) === 0x40) { at = index; break; }
      let colon = -1;
      for (let index = start; index < at; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 0x40) break;
        if (code === 0x3a) { colon = index; break; }
      }
      if (at < 0 || colon < 0 || colon + 1 >= at) return { end, out: text.slice(match.index, end) };
      return { end: at + 1, out: `${match[0]}${replace("")}@` };
    });
  }
  text = replaceSpans(text, httpUrlRe, (match) => {
    const end = runEnd(text, match.index + match[0].length, urlCharacter);
    if (end === match.index + match[0].length) return undefined;
    const url = text.slice(match.index, end);
    const redacted = replaceSpans(url, urlQuerySecretRe, (query) => {
      const start = query.index + query[0].length;
      const valueEnd = runEnd(url, start, queryValueCharacter);
      const value = url.slice(start, valueEnd);
      if (value === "" || value === redactedSecret) return undefined;
      return { end: valueEnd, out: `${query[0]}${replace(value)}` };
    });
    return { end, out: redacted };
  });
  // The key stays, so the model can still say which setting held a secret. In a URL, a value ends at `&` or `#` as
  // the query rule read it, so `token=[redacted_secret]&page=2` keeps the rest of its URL; the matches come in order,
  // so one walk over the URL spans finds each value's URL.
  const spans = urlSpans(text);
  let span = 0;
  text = replaceSpans(text, secretPairRe, (match) => {
    const start = match.index + match[0].length;
    while (span < spans.length && (spans[span + 1] ?? 0) <= start) span += 2;
    const value = valueAt(text, start, span < spans.length && (spans[span] ?? 0) <= start);
    if (value === undefined) return undefined;
    const reference = value.quote === "" ? referenceEnd(text, start) : undefined;
    if (reference !== undefined && reference >= value.end && isPlaceholderValue(text.slice(start, reference))) return { end: reference, out: text.slice(match.index, reference) };
    const whole = text.slice(start, value.end);
    if (isPlaceholderValue(whole)) return { end: value.end, out: text.slice(match.index, value.end) };
    return { end: value.end, out: `${match[0]}${value.closed ? `${value.quote}${replace(whole)}${value.quote}` : replace(whole)}` };
  });
  text = replaceSpans(text, keyPrefixRe, (match) => {
    const end = runEnd(text, match.index + match[0].length, prefixedKeyCharacter);
    return { end, out: replace(text.slice(match.index, end)) };
  });
  text = text.replace(cloudAccessKeyRe, replace);
  text = replaceSpans(text, jwtStartRe, (match) => {
    // eyJ<at least 8>.eyJ<at least 8>.<at least 8>, each part read whole; a start that is no JWT skips its first run,
    // which a later start inside it would only read again.
    const first = runEnd(text, match.index + 3, base64UrlCharacter);
    if (first - match.index - 3 < 8 || text.charAt(first) !== "." || !text.startsWith("eyJ", first + 1)) return { end: first, out: text.slice(match.index, first) };
    const second = runEnd(text, first + 4, base64UrlCharacter);
    if (second - first - 4 < 8 || text.charAt(second) !== ".") return { end: first, out: text.slice(match.index, first) };
    const third = runEnd(text, second + 1, base64UrlCharacter);
    if (third - second - 1 < 8) return { end: first, out: text.slice(match.index, first) };
    return { end: third, out: replace(text.slice(match.index, third)) };
  });
  text = replaceSpans(text, urlOrBase64UrlRunRe, (match) => {
    if (match[1] !== undefined) {
      const end = runEnd(text, match.index + match[0].length, urlRunCharacter);
      return end === match.index + match[0].length ? undefined : { end, out: text.slice(match.index, end) };
    }
    const end = runEnd(text, match.index + match[0].length, base64UrlCharacter);
    const token = text.slice(match.index, end);
    return { end, out: isMixedBase64UrlToken(token) ? replace(token) : token };
  });
  return { text, count };
}

/**
 * Secret-shape filter after NFC normalization (Step 3 §6 & ADR 0053).
 * Uses the same patterns as `redactSecretShapes` so detection and redaction never drift.
 */
export function containsSecretShape(input: string): boolean {
  return redactSecretShapes(input).count > 0;
}
