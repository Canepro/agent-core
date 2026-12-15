const strings = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]); // DCS, SOS, OSC, PM, APC
const controls = /(?!(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f]|(?<=[#*0-9])\ufe0f\u20e3)[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

// Consume a control string as a unit, including any apparent commands
// inside it. A missing terminator consumes the rest of the input.
function strip(input: string): string {
  let plain = "";
  for (let i = 0; i < input.length;) {
    let code = input.charCodeAt(i++);
    const escape = code === 0x1b;
    if (escape) {
      const next = input.codePointAt(i);
      if (next === undefined) break;
      i += next > 0xffff ? 2 : 1;
      if (next < 0x40 || next > 0x5f) continue;
      code = next + 0x40;
    }
    if (code === 0x9b) {
      while (i < input.length) {
        const byte = input.charCodeAt(i++);
        if (byte >= 0x40 && byte <= 0x7e) break;
      }
    } else if (strings.has(code)) {
      while (i < input.length) {
        const byte = input.charCodeAt(i++);
        if (byte === 0x9c || (code === 0x9d && byte === 7)) break;
        if (byte === 0x1b && input[i] === "\\") { i++; break; }
      }
    } else if (!escape) plain += String.fromCharCode(code);
  }
  return plain.replace(controls, "?");
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const wide = [
  [0x1100, 0x115f], [0x2329, 0x232a], [0x2e80, 0xa4cf], [0xa960, 0xa97c],
  [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6b],
  [0xff01, 0xff60], [0xffe0, 0xffe6], [0x16fe0, 0x18dff], [0x1aff0, 0x1b2ff],
  [0x1f200, 0x1f2ff], [0x20000, 0x3fffd],
] as const;

function width(cluster: string): number {
  if (/^\p{Mark}+$/u.test(cluster)) return 0;
  if (/[\p{Emoji_Presentation}\ufe0f\u20e3]/u.test(cluster)) return 2;
  const code = cluster.codePointAt(0) ?? 0;
  return wide.some(([first, last]) => code >= first && code <= last) ? 2 : 1;
}

/** Fit one field without splitting a character or carrying terminal controls. */
export function fit(input: string, cells: number, pad = false): string {
  let result = "";
  for (const { segment } of graphemes.segment(strip(input))) {
    const size = width(segment);
    if (size > cells) break;
    cells -= size;
    result += segment;
  }
  return pad ? result + " ".repeat(Math.max(0, cells)) : result;
}
