import { z } from "zod";

const questionLimit = 8000;
/**
 * The characters JavaScript's `String.prototype.trim` removes: ECMAScript white space and line terminators.
 * Release 0.4.31 and earlier trim the question with `trim()`, so both signed ask routes keep that rule under
 * contract 1.0.0 (ADR 0061). The schema publishes this list, and a test checks it against the runtime's `trim()`.
 */
export const trimmedCharacters = "\t\n\v\f\r \u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
// Every listed character is one UTF-16 code unit, so each index is one character.
const trimClass = Array.from({ length: trimmedCharacters.length }, (_, index) => "\\u" + trimmedCharacters.charCodeAt(index).toString(16).toUpperCase().padStart(4, "0")).join("");
// Validators use different regex flags. Count a surrogate pair as one code point even without Unicode mode.
const surrogatePair = String.raw`[\uD800-\uDBFF][\uDC00-\uDFFF]`;
const codePoint = `(?:${surrogatePair}|(?!${surrogatePair})[\\s\\S])`;
/** The legacy question rule of both signed ask routes: JavaScript trim, then 1 to 8,000 Unicode code points. */
export const questionText = z.string().trim().pipe(z.string().min(1).max(questionLimit)).meta({
  pattern: `^[${trimClass}]*(?=[^${trimClass}])${codePoint}{0,${questionLimit - 1}}(?=[^${trimClass}])${codePoint}[${trimClass}]*$`,
  description: "Trim from both ends the characters JavaScript's String.prototype.trim removes (tab, LF, VT, FF, CR, space, "
    + "U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF), then count 1 to 8000 Unicode code points.",
});
