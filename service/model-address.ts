// A model address holds no user info (a user name or a password), no query and no fragment: a key belongs in the key
// setting or file and goes in a header, so it has no place in those parts of the address. This is the one rule for every
// place that reads a model address: AGENT_CORE_MODEL_URL and a route's url (config.ts validateRouteUrl), an agent record's
// model address (contract/builder.ts), a seat record's model and fallback model address (seats/record.ts) and a registry
// entry's profile.model.address (token-agent/model.ts). It does not look for a key elsewhere in an address.

/** The fixed refusal code. An error names it and the field, never the value. */
export const modelAddressHoldsCredential = "model-address-holds-credential";

/**
 * Whether an address holds user info (a user name or a password, an empty one before an `@` included), a query or a
 * fragment, an empty `?` or `#` included. Text that is not a URL holds none here: each caller's own URL check refuses it.
 */
export function holdsAddressCredential(text: string): boolean {
  let url: URL;
  try { url = new URL(text); } catch { return false; }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || /[?#]/.test(text)) return true;
  // The parser drops an empty user name and password ("https://@host", "https://:@host"), so the authority's own text
  // is read for the `@` that ends user info, with tab, newline and carriage return removed first, as the parser does.
  const stripped = text.replace(/[\t\n\r]/g, "");
  const authority = stripped.slice(stripped.indexOf(":") + 1).replace(/^[/\\]*/, "").split(/[/\\]/, 1)[0] ?? "";
  return authority.includes("@");
}

/** The Zod refinement the record and registry schemas use: one issue with the fixed code, and no later check on that field. */
export const noAddressCredential = [
  (text: string): boolean => !holdsAddressCredential(text),
  { message: modelAddressHoldsCredential, abort: true },
] as const;
