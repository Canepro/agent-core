import { describe, expect, it } from "vitest";
import secretVectors from "../contract/fixtures/secret-shape-vectors.json" with { type: "json" };
import { containsSecretShape, isPlaceholderValue, isSecretKeyName, redactedSecret, redactSecretShapes } from "./secret-shapes.ts";

describe("secret-shapes (shared secret detector and redactor)", () => {
  it("matches and redacts every shared positive vector and leaves every negative vector untouched", () => {
    for (const vec of secretVectors.positive) {
      const sample = vec.parts.join("");
      expect(containsSecretShape(sample), `positive ${vec.id}`).toBe(true);
      const redacted = redactSecretShapes(sample);
      expect(redacted.count, `count ${vec.id}`).toBeGreaterThan(0);
      expect(redacted.text, `redacted ${vec.id}`).toContain(redactedSecret);
    }
    for (const vec of secretVectors.negative) {
      expect(containsSecretShape(vec.text), `negative ${vec.id}`).toBe(false);
      const redacted = redactSecretShapes(vec.text);
      expect(redacted.count, `negative count ${vec.id}`).toBe(0);
      expect(redacted.text, `negative unchanged ${vec.id}`).toBe(vec.text);
    }
  });

  it("redacts credentials in URL query strings, userinfo, webhook URLs, short quoted X-Auth-Token values, and zero-width-split tokens while preserving safe URLs", () => {
    const queryUrl = ["https://api.example.invalid/export?", "token=", "SyntheticTok0011", "&api_key=", "SyntheticKey0022", "&page=2"].join("");
    const redactedQuery = redactSecretShapes(queryUrl);
    expect(redactedQuery.count).toBe(2);
    expect(redactedQuery.text).toBe(`https://api.example.invalid/export?token=${redactedSecret}&api_key=${redactedSecret}&page=2`);

    const userInfoUrl = ["https://svc:", "SyntheticPass0033", "@git.example.invalid/repo.git"].join("");
    const redactedUserInfo = redactSecretShapes(userInfoUrl);
    expect(redactedUserInfo.count).toBe(1);
    expect(redactedUserInfo.text).toBe(`https://${redactedSecret}@git.example.invalid/repo.git`);

    const slackHook = ["Post to https://hooks.slack.com/services/", "T0/B0/", "SyntheticHook0044"].join("");
    const redactedHook = redactSecretShapes(slackHook);
    expect(redactedHook.count).toBe(1);
    expect(redactedHook.text).toBe(`Post to ${redactedSecret}`);

    const shortQuoted = ["X-Auth-Token", ": \"", "rcTok7", "\""].join("");
    const redactedShort = redactSecretShapes(shortQuoted);
    expect(redactedShort.count).toBe(1);
    expect(redactedShort.text).toBe(redactedSecret);

    const quoted43 = ["X-Auth-Token", ": \"", "AbCdEf0123456789AbCdEf", "0123456789AbCdEf01234", "\""].join("");
    const redacted43 = redactSecretShapes(quoted43);
    expect(redacted43.count).toBe(1);
    expect(redacted43.text).toBe(redactedSecret);

    const zeroWidth = ["ghp_", "\u200b", "SyntheticToken00112233445566"].join("");
    const redactedZw = redactSecretShapes(zeroWidth);
    expect(redactedZw.count).toBe(1);
    expect(redactedZw.text).toBe(redactedSecret);

    // Safe URLs and ZWJ emoji remain intact.
    const safe = "See https://chat.example.invalid/channel/support-ops?msg=m1 and https://docs.rocket.chat/search?q=abac&page=2 👨‍👩‍👧‍👦";
    expect(redactSecretShapes(safe)).toEqual({ text: safe, count: 0 });
  });

  // T-g3-15: one row for each detector change of the pre-cut ruling (section 3.5), with positives, false-positive
  // guards, idempotence, line preservation and linear time. Every value is built at run time from generated characters.
  const generated = (seed: number, length: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789") => {
    let state = seed >>> 0;
    let out = "";
    for (let index = 0; index < length; index += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out += alphabet.charAt(state % alphabet.length);
    }
    return out;
  };
  const value = (seed: number) => generated(seed, 20);
  const armour = (edge: "BEGIN" | "END", kind = "RSA PRIV") => ["-----", edge, " ", kind, "ATE KEY-----"].join("");
  const body = (seed: number, lines: number) => Array.from({ length: lines }, (_, index) => generated(seed + index, 64, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"));

  it("T-g3-15: redacts environment, compound and quoted secret keys' values, keeps the key, and keeps placeholders", () => {
    const pairs: [key: string, separator: string, secret: string][] = [
      ["DB_PASS" + "WORD", "=", value(1)], ["POSTGRES_PASS" + "WORD", ": ", value(2)], ["GITHUB_TOK" + "EN", "=", value(3)],
      ["aws_secret_access_" + "key", " = ", value(4)], ["client" + "Secret", ": ", value(5)], ["Account" + "Key", "=", value(6)],
      ["SharedAccess" + "Signature", "=", value(7)], ["x-api-" + "key", ": ", value(8)], ["db.pass" + "wd", "=", value(9)],
      ["\"pass" + "word\"", ": ", `"${value(10)}"`], ["'api_" + "key'", ": ", `'${value(11)}'`], ["credent" + "ials", ": ", value(12)],
    ];
    for (const [key, separator, secret] of pairs) {
      const line = `${key}${separator}${secret}`;
      const out = redactSecretShapes(`config ${line} end`);
      expect(out.count, line).toBe(1);
      expect(out.text, line).not.toContain(secret.replace(/^["']|["']$/g, ""));
      expect(out.text, line).toContain(`${key}${separator}`);
    }
    for (const kept of ["pass" + "word: ${DB_PASSWORD}", "tok" + "en: <your token>", "sec" + "ret: true", "pass" + "word: ****", "api_" + "key: xxxx", "tok" + "en: null", "pass" + "word=$DB_PASSWORD", "max_tok" + "ens: 4096", "tok" + "en_count: 12"]) {
      expect(redactSecretShapes(kept), kept).toEqual({ text: kept, count: 0 });
    }
    for (const name of ["DB_PASSWORD", "GITHUB_TOKEN", "aws_secret_access_key", "clientSecret", "AccountKey", "password", "x-api-key"]) expect(isSecretKeyName(name), name).toBe(true);
    for (const name of ["max_tokens", "token_count", "keyboard", "primary_key", "secrets_manager_region"]) expect(isSecretKeyName(name), name).toBe(false);
  });

  it("T-g3-15: replaces the userinfo of any URL that holds a password, keeping host, port and path, and a bare username", () => {
    for (const scheme of ["postgres", "mysql", "mongodb+srv", "amqp", "ldap", "smtp", "https"]) {
      const secret = value(20);
      const out = redactSecretShapes(`dsn ${scheme}://app:${secret}@db.internal:5432/main?sslmode=require`);
      expect(out.text, scheme).toBe(`dsn ${scheme}://${redactedSecret}@db.internal:5432/main?sslmode=require`);
    }
    expect(redactSecretShapes(`cache redis://:${value(21)}@cache.internal:6379/0`).text).toBe(`cache redis://${redactedSecret}@cache.internal:6379/0`);
    for (const kept of ["clone ssh://git@code.example.invalid/repo.git", "db postgres://reader@db.internal/main", "See https://docs.rocket.chat/docs/configure-e2e-encryption and https://github.com/RocketChat/Rocket.Chat/pull/36001"]) {
      expect(redactSecretShapes(kept), kept).toEqual({ text: kept, count: 0 });
    }
  });

  it("T-g3-15: redacts the provider prefixes the ruling adds", () => {
    const prefixed = [
      ["gl", "sa_", generated(30, 32), "_", generated(31, 8, "0123456789abcdef")], ["gl", "c_", generated(32, 40)], ["sk", "_live_", generated(33, 24)],
      ["sk", "_test_", generated(34, 24)], ["rk", "_live_", generated(35, 24)], ["np", "m_", generated(36, 36)], ["xa", "pp-1-", generated(37, 30)],
      ["AT", "ATT3x", generated(38, 40)], ["ya", "29.", generated(39, 40)],
    ].map((parts) => parts.join(""));
    for (const token of prefixed) {
      const out = redactSecretShapes(`use ${token} here`);
      expect(out, token).toEqual({ text: `use ${redactedSecret} here`, count: 1 });
    }
  });

  it("T-g3-15: redacts a private key block with either end missing, keeping its lines, within 256 lines", () => {
    const lines = body(40, 6);
    const whole = `before\n${armour("BEGIN")}\n${lines.join("\n")}\n${armour("END")}\nafter`;
    const headerOnly = `before\n${armour("BEGIN")}\n${lines.join("\n")}\n\nafter words`;
    const footerOnly = `before words\n${lines.join("\n")}\n${armour("END")}\nafter`;
    const pgp = `${armour("BEGIN", "PGP PRIV").replace("KEY-----", "KEY BLOCK-----")}\nVersion: Synthetic 1\n\n${lines.join("\n")}\n${armour("END", "PGP PRIV").replace("KEY-----", "KEY BLOCK-----")}`;
    const oneLine = `{"private_key": "${armour("BEGIN")}\\n${lines.join("\\n")}\\n${armour("END")}\\n", "kept": 1}`;
    for (const text of [whole, headerOnly, footerOnly, pgp, oneLine]) {
      const out = redactSecretShapes(text);
      expect(out.count, text.slice(0, 40)).toBe(1);
      for (const line of lines) expect(out.text).not.toContain(line.slice(10, 30));
      // Line preserving: the text keeps its line count.
      expect(out.text.split("\n")).toHaveLength(text.split("\n").length);
    }
    // One marker a block, then the block's own line breaks.
    expect(redactSecretShapes(headerOnly).text).toBe(`before\n${redactedSecret}${"\n".repeat(6)}\n\nafter words`);
    expect(redactSecretShapes(footerOnly).text).toBe(`before words\n${redactedSecret}${"\n".repeat(6)}\nafter`);
    expect(redactSecretShapes(oneLine).text).toBe(`{"private_key": "${redactedSecret}\\n", "kept": 1}`);
    // A block past 256 lines stops there; the lines after it are not taken.
    // Lower-case lines, so no other rule takes the lines past the block.
    const lower = Array.from({ length: 300 }, (_, index) => generated(50 + index, 64, "abcdefghijklmnopqrstuvwxyz0123456789+/"));
    const long = redactSecretShapes(`${armour("BEGIN")}\n${lower.join("\n")}`).text.split("\n");
    expect(long.slice(0, 257)).toEqual([redactedSecret, ...Array.from({ length: 256 }, () => "")]);
    expect(long[257]).toBe(lower[256]);
  });

  it("T-g3-15: leaves digests, ids, names, prose and allowlisted URLs alone", () => {
    for (const kept of [
      "commit 438544159fd6359527759d2a97dd227ae9f6c58c", "id c7e4b2a1-8f39-4d6e-a512-90c3f7e81b44", "room Y3Kd8JmN2pQxR7vTb", "pod api-server-7d9f8b6c5d-x2k9q",
      "trace 4bf92f3577b34da6a3ce929d0e0e4736", "image sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "The endpoint uses Bearer authentication.",
      "max_tokens: 4096 and token_count: 12", "See https://docs.rocket.chat/docs/rocketchat-environment-configuration and https://github.com/RocketChat/Rocket.Chat/issues/36001",
    ]) expect(redactSecretShapes(kept), kept).toEqual({ text: kept, count: 0 });
  });

  it("T-g3-15: is idempotent: redacting its own output finds nothing", () => {
    const samples = [
      `env ${"DB_PASS" + "WORD"}=${value(60)} and ${"gl" + "sa_"}${generated(61, 32)} and postgres://u:${value(62)}@h/d`,
      `${armour("BEGIN")}\n${body(63, 3).join("\n")}\n${armour("END")}`, `{"password": "${value(64)}", "kept": true}`,
      ...secretVectors.positive.map((vec) => vec.parts.join("")),
    ];
    for (const sample of samples) {
      const once = redactSecretShapes(sample);
      expect(redactSecretShapes(once.text), sample.slice(0, 40)).toEqual({ text: once.text, count: 0 });
    }
  });

  it("T-g3-15: runs in linear time, without throwing, on 2 MiB of unterminated key headers and other adversarial runs", () => {
    const twoMiB = 2 * 1024 * 1024;
    const fill = (unit: string) => unit.repeat(Math.ceil(twoMiB / unit.length)).slice(0, twoMiB);
    for (const adversarial of [
      fill(`${armour("BEGIN")}\n`), fill(`${armour("END")}\n`), fill("sk-sk-"), fill("pass" + "word=\""), fill("a_b_c_d_e_f_g_h_"), fill("x://a:b"), fill("eyJa."), fill("A".repeat(47) + " "),
      // One unbroken run: without bounded runs, a long one overflows the regular-expression engine's stack.
      fill("aB3"), fill(" ".repeat(64) + "x"),
      // Long credential runs read whole, starts that are no JWT, and quoted values full of escapes.
      `Bearer ${fill("a")}`, `${"pass" + "word"}=${fill("b")}`, `${"pass" + "word"}: "${fill("\\\"")}`, fill("eyJ-"), `https://h.invalid/?token=${fill("c")}`, `xy://u:${fill("p")}`,
      // Newline-dense sources around armour lines (G3-OPS-02): no line is read twice, and none is kept in a list.
      `${"PRIVATE" + " KEY"}${fill("\n")}`, `${armour("BEGIN")}${fill("\n")}${armour("END")}`, fill(`${armour("BEGIN")}\n\n`), fill(`\r\n${armour("END")}`),
      `${armour("BEGIN")}\n${fill(`${armour("END")} `)}`, fill(`${armour("BEGIN")} x ${armour("END")} `),
    ]) {
      const started = performance.now();
      redactSecretShapes(adversarial);
      expect(performance.now() - started, adversarial.slice(0, 20)).toBeLessThan(3000);
    }
  });

  // G3-OPS-01: every line from a BEGIN to its END goes whatever its shape, and a body line of any length or indent is
  // key material on a block's open side.
  it("G3-OPS-01: masks long, deeply indented and arbitrary key block lines, keeping each line break, with LF or CRLF", () => {
    const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const long1025 = generated(70, 1025, base64);
    const long3200 = generated(71, 3200, base64);
    const indented = `${" ".repeat(100)}${generated(72, 64, base64)}\t`;
    const arbitrary = "this synthetic line is not base64, has spaces & symbols!";
    const masked = (lines: number) => `${redactedSecret}${"\n".repeat(lines - 1)}`;
    const cases: [input: string, expected: string, secret: string][] = [
      [`before\n${armour("BEGIN")}\n${long1025}\n${armour("END")}\nafter`, `before\n${masked(3)}\nafter`, long1025],
      [`before\n${armour("BEGIN")}\n${long3200}\n${armour("END")}\nafter`, `before\n${masked(3)}\nafter`, long3200],
      [`before\n${armour("BEGIN")}\n${long3200}\n\nafter words`, `before\n${masked(2)}\n\nafter words`, long3200],
      [`before words\n${long1025}\n${armour("END")}\nafter`, `before words\n${masked(2)}\nafter`, long1025],
      [`before\n${armour("BEGIN")}\n${indented}\n${body(73, 2).join("\n")}\n\nafter words`, `before\n${masked(4)}\n\nafter words`, indented],
      [`before words\n${indented}\n${armour("END")}\nafter`, `before words\n${masked(2)}\nafter`, indented],
      [`before\n${armour("BEGIN")}\n${body(74, 1).join("")}\n${arbitrary}\n${body(75, 1).join("")}\n${armour("END")} tail`, `before\n${masked(5)} tail`, arbitrary],
    ];
    for (const [input, expected, secret] of cases) {
      for (const [text, want] of [[input, expected], [input.replaceAll("\n", "\r\n"), expected.replaceAll("\n", "\r\n")]] as const) {
        const out = redactSecretShapes(text);
        expect(out, text.slice(0, 60)).toEqual({ text: want, count: 1 });
        const core = secret.trim();
        for (let at = 0; at + 16 <= core.length; at += 16) expect(out.text).not.toContain(core.slice(at, at + 16));
      }
    }
    // A matching END more than 256 lines away does not join the block: the open side stops at 256 lines.
    const far = redactSecretShapes(`${armour("BEGIN")}\n${body(76, 300).join("\n")}\n${armour("END")}`).text.split("\n");
    // The open side takes the header and 256 lines; the footer then takes the 44 body lines left before it.
    expect(far).toEqual([redactedSecret, ...Array.from({ length: 256 }, () => ""), redactedSecret, ...Array.from({ length: 44 }, () => "")]);
  });

  // G3-OPS-10: a block's empty or short lines are its line breaks only, so the output never outgrows the input.
  it("G3-OPS-10: a key block of empty, one-character or blank-separated lines keeps its line count and never grows", () => {
    const [begin, end] = [armour("BEGIN"), armour("END")];
    const breaks = `${redactedSecret}${"\n".repeat(256)}`;
    const cases: [name: string, block: string, expected: string, body: string][] = [
      ["paired, 255 empty lines", `before\n${begin}\n${"\n".repeat(255)}${end}\nafter`, `before\n${breaks}\nafter`, ""],
      ["paired, 255 one-character lines", `before\n${begin}\n${Array.from({ length: 255 }, () => "A").join("\n")}\n${end}\nafter`, `before\n${breaks}\nafter`, "A"],
      ["BEGIN only, blank lines between body lines", `before\n${begin}${"\n\nAAAA".repeat(128)}\n\nafter words`, `before\n${breaks}\n\nafter words`, "AAAA"],
      ["END only, blank lines between body lines", `before words\n${"AAAA\n\n".repeat(128)}${end}\nafter`, `before words\n${breaks}\nafter`, "AAAA"],
    ];
    for (const [name, block, expected, body] of cases) {
      for (const [input, want] of [[block, expected], [block.replaceAll("\n", "\r\n"), expected.replaceAll("\n", "\r\n")]] as const) {
        const out = redactSecretShapes(input);
        expect(out, name).toEqual({ text: want, count: 1 });
        // Repeated, as an attachment of such blocks would be: still no longer than its source, line for line.
        const many = Array.from({ length: 40 }, () => input).join("\n");
        const redacted = redactSecretShapes(many);
        expect(redacted.count, name).toBe(40);
        expect(redacted.text.length, name).toBeLessThanOrEqual(many.length);
        expect(redacted.text.split(/\r\n|\n|\r/), name).toHaveLength(many.split(/\r\n|\n|\r/).length);
        if (body !== "") expect(redacted.text.replaceAll(redactedSecret, ""), name).not.toContain(body);
      }
    }
  });

  // G3-OPS-03 and G3-OPS-04: a value that only looks like a reference is a value, and a URL ends where the URL rules end it.
  it("G3-OPS-03/04: redacts passwords that start like references, keeps real references, and reads past a quoted URL", () => {
    const key = "pass" + "word";
    for (const secret of [["$ecret", "Passw0rd"], ["<Tr0ub4", "dor&3"], ["${s3cr3t", "Value"], ["<Tr0ub4>", "dor&3"]].map((parts) => parts.join(""))) {
      expect(isPlaceholderValue(secret), secret).toBe(false);
      expect(redactSecretShapes(`${key}=${secret}\nnext`), secret).toEqual({ text: `${key}=${redactedSecret}\nnext`, count: 1 });
      expect(redactSecretShapes(`{"${key}": "${secret}"}`), secret).toEqual({ text: `{"${key}": "${redactedSecret}"}`, count: 1 });
    }
    for (const kept of ["$DB_PASSWORD", "$(DB_PASSWORD)", "${DB_PASSWORD}", "${db_password}", "<your token>", "<paste the key here>", "%DB_PASSWORD%", "{{ .Values.db }}", "{% raw %}", "TRUE", "None", "undefined", "****", "XXXX"]) {
      expect(isPlaceholderValue(kept), kept).toBe(true);
      expect(redactSecretShapes(`${key}=${kept}`), kept).toEqual({ text: `${key}=${kept}`, count: 0 });
    }
    const cookie = ["Q7mK2xV9pL4sT8wN1bR6yH3j", "F5dC0gZ2aE7uI4oP9kM1nB3v"].join("");
    const har = `{"url":"https://chat.example.test/api/v1/me","cookie":"rc_session=${cookie}"}`;
    expect(redactSecretShapes(har)).toEqual({ text: `{"url":"https://chat.example.test/api/v1/me","cookie":"rc_session=${redactedSecret}"}`, count: 1 });
  });

  // G3-OPS-11: the 48-run rule's URL skip ends at a comma, semicolon or bar, so a CSV field after a URL is judged.
  it("G3-OPS-11: redacts a 48-character token in the CSV field after a URL, and keeps a URL's own path and query", () => {
    const token = ["Q7mK2xV9pL4sT8wN1bR6yH3j", "F5dC0gZ2aE7uI4oP9kM1nB3v"].join("");
    for (const separator of [",", ";", "|"]) {
      expect(redactSecretShapes(`https://chat.example.test/api/v1/me${separator}${token}`), separator).toEqual({ text: `https://chat.example.test/api/v1/me${separator}${redactedSecret}`, count: 1 });
    }
    const url = `https://files.example.invalid/download/${token}?page=${token}#${token}`;
    expect(redactSecretShapes(`see ${url} for the file`)).toEqual({ text: `see ${url} for the file`, count: 0 });
  });

  // T-g3-16: a marker exempts only a value that is wholly markers; text beside a marker may be the rest of a secret.
  it("T-g3-16: a value with text beside a marker is no placeholder, and is replaced whole", () => {
    const tail = generated(110, 24, "abcdefghijkmnopqrstuvwxyz");
    const head = generated(111, 24, "abcdefghijkmnopqrstuvwxyz");
    expect([isPlaceholderValue(redactedSecret), isPlaceholderValue(`"${redactedSecret}"`), isPlaceholderValue(`${redactedSecret}\\n`)]).toEqual([true, true, true]);
    expect([isPlaceholderValue(`${redactedSecret}${tail}`), isPlaceholderValue(`${head}${redactedSecret}`), isPlaceholderValue(`"${redactedSecret} ${tail}"`)]).toEqual([false, false, false]);
    const key = "pass" + "word";
    expect(redactSecretShapes(`{"${key}": "${redactedSecret}${tail}", "user": "kept-name"}`)).toEqual({ text: `{"${key}": "${redactedSecret}", "user": "kept-name"}`, count: 1 });
    expect(redactSecretShapes(`${key}=${head}${redactedSecret}`)).toEqual({ text: `${key}=${redactedSecret}`, count: 1 });
    // The exact marker is still a placeholder: redacting it again finds nothing.
    for (const kept of [`${key}: ${redactedSecret}`, `{"${key}": "${redactedSecret}"}`]) expect(redactSecretShapes(kept)).toEqual({ text: kept, count: 0 });
  });

  // T-g3-17: a credential longer than a pattern's bound is taken whole, with nothing left after the marker.
  it("T-g3-17: credentials at and past each bound are replaced whole, leaving no tail", () => {
    const lower = (seed: number, length: number) => generated(seed, length, "abcdefghijkmnopqrstuvwxyz");
    const key = "pass" + "word";
    for (const length of [4096, 4097, 6000]) {
      const token = lower(120 + length, length);
      const cases: [input: string, expected: string][] = [
        [`Authorization: Bearer ${token} done`, `Authorization: ${redactedSecret} done`],
        [`${key}=${token} done`, `${key}=${redactedSecret} done`],
        [`{"${key}": "${token}", "kept": 1}`, `{"${key}": "${redactedSecret}", "kept": 1}`],
        [`X-Auth-Token: ${token} done`, `${redactedSecret} done`],
        [`get https://h.invalid/x?token=${token}&page=2 done`, `get https://h.invalid/x?token=${redactedSecret}&page=2 done`],
      ];
      for (const [input, expected] of cases) {
        const out = redactSecretShapes(input);
        expect(out.text, `${input.slice(0, 30)} ${String(length)}`).toBe(expected);
        expect(out.text).not.toContain(token.slice(-12));
      }
    }
    // A password longer than 256 characters, on a host that looks like nothing else.
    const password = lower(130, 300);
    expect(redactSecretShapes(`cache redis://app:${password}@localhost:6379/0`).text).toBe(`cache redis://${redactedSecret}@localhost:6379/0`);
    // A prefixed key past 1,024 characters, a JWT part past 8,192 and a mixed base64url run past 8,192 with a plain tail.
    const prefixed = `${["gh", "p_"].join("")}${generated(131, 2000)}`;
    const jwt = `eyJ${generated(132, 20)}.eyJ${generated(133, 9000)}.${generated(134, 40)}`;
    const run = `${generated(135, 8192, "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789")}${lower(136, 200)}`;
    for (const secret of [prefixed, jwt, run]) {
      expect(redactSecretShapes(`use ${secret} now`), secret.slice(0, 12)).toEqual({ text: `use ${redactedSecret} now`, count: 1 });
    }
  });

  // T-g3-18: a quoted value is read to its real closing quote, stepping over escaped quotes and backslashes.
  it("T-g3-18: escaped quotes and backslashes inside a quoted secret leave no suffix, and the next field stays", () => {
    const key = "pass" + "word";
    const first = generated(140, 12, "abcdefghijkmnopqrstuvwxyz");
    const second = generated(141, 18, "abcdefghijkmnopqrstuvwxyz");
    for (const escape of ["\\\"", "\\\\", "\\\\\\\""]) {
      const input = `{"${key}": "${first}${escape}${second}", "user": "kept-name"}`;
      const out = redactSecretShapes(input);
      expect(out, input).toEqual({ text: `{"${key}": "${redactedSecret}", "user": "kept-name"}`, count: 1 });
    }
    // A value ending in an escaped backslash closes at the quote after it.
    expect(redactSecretShapes(`{"${key}": "${first}\\\\", "user": "kept-name"}`).text).toBe(`{"${key}": "${redactedSecret}", "user": "kept-name"}`);
    // YAML's doubled single quote is part of the value.
    expect(redactSecretShapes(`${key}: '${first}''${second}'\nuser: kept-name`).text).toBe(`${key}: '${redactedSecret}'\nuser: kept-name`);
  });
});
