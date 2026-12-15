import { request as httpRequest } from "node:http";

import { fakeAskerRoles, fakeRocketChat, token } from "./token-agent.ts";

// Loaded with `node --import` ahead of service/token-agent/main.ts by token-agent/boot.test.ts, so the real token
// host starts in its own process against fakes behind the global fetch and WebSocket it uses: the fake Rocket.Chat
// (token-agent.ts) at https://rc.boot.invalid (or the private origin BOOT_TEST_RC_ORIGIN names) and a fake Groq chat completions endpoint at Groq's fixed address (or the
// private address BOOT_TEST_MODEL_COMPLETIONS names). Any
// other address is refused and its origin noted, so nothing leaves the process but Postgres. Once the bot listens,
// one person asks one question; when the answer is posted, one JSON line says what happened and the host is sent
// SIGTERM. With BOOT_TEST_ABOUT_ME set, the first completion calls about_me instead, and the line carries the facts the
// second request gave the model. With BOOT_TEST_HEALTHZ set, once the bot listens the harness GETs the process's own
// /healthz on TOKEN_AGENT_PORT and the line carries that status and body, then the host is sent SIGTERM without a
// question. With BOOT_TEST_ADMIN_AGENT set, once the file's bot listens the harness creates a second agent on the admin
// listener (BOOT_TEST_ADMIN_PORT, operator token BOOT_TEST_ADMIN_TOKEN), edits it once it listens, removes it, and waits
// for its retirement to settle or stay pending; with BOOT_TEST_ADMIN_SETTLE set it only waits for a retirement pending
// from an earlier run to settle. The line carries each status and the retirement's state. BOOT_TEST_LOGOUT lets the
// fake Rocket.Chat end a token on logout. With BOOT_TEST_FIRST_AGENT set, the host starts with no agent: the harness
// reads /healthz, creates the agent on the admin listener with the operator token, then asks as above, and the line
// carries that first health and the create's status. BOOT_TEST_FIRST_AGENT=retire removes that agent once it listens
// and reads /healthz while its retirement is unconfirmed: with BOOT_TEST_LOGOUT=held, the fake's logout waits until the
// harness lets it go, then /healthz is read again once the release is confirmed. BOOT_TEST_FIRST_AGENT=skills creates
// nothing: the line carries that first health and the admin GET /skills status, health and agents. Every id, name, key and text is synthetic.

// BOOT_TEST_RC_ORIGIN moves the fake Rocket.Chat to an operator's own address, as an offline start uses.
const rcOrigin = process.env["BOOT_TEST_RC_ORIGIN"] ?? "https://rc.boot.invalid";
// BOOT_TEST_MODEL_COMPLETIONS moves the fake model to an operator's own address, as an offline start uses.
const groqCompletions = process.env["BOOT_TEST_MODEL_COMPLETIONS"] ?? "https://api.groq.com/openai/v1/chat/completions";
const bot = { id: "bot-boot-1", username: "boot-bot" };
// The admin agent's own bot, with its own synthetic token.
const second = { id: "bot-boot-2", username: "boot-bot-two", token: "synthetic-boot-second-token-0123456789" };
const answerText = "A synthetic Groq answer.";
const logoutHeld = process.env["BOOT_TEST_LOGOUT"] === "held";
let logoutReached = false;
let letLogout: () => void = () => undefined;
const logoutLatch = new Promise<void>((resolve) => { letLogout = () => { resolve(); }; });
const rc = fakeRocketChat([{ ...bot, token, type: "bot" }, { ...second, type: "bot" }], { logout: logoutHeld ? () => { logoutReached = true; return logoutLatch; } : process.env["BOOT_TEST_LOGOUT"] === "1" });
rc.user("asker-1", "boot-asker");
rc.room("room-1", "c", [bot.id, "asker-1"]);
const roles = fakeAskerRoles(rc);
const seen = { groq: 0, groqAuthorized: true, refused: [] as string[] };
const askAboutMe = process.env["BOOT_TEST_ABOUT_ME"] === "1";
// Set, the process stays up after the answer so a test can scrape, and the test sends SIGTERM itself.
const holdForMetrics = process.env["BOOT_TEST_METRICS"] === "1";
let aboutMe: unknown;

/** One streamed chat completion in the OpenAI-compatible shape Groq answers with, usage on its last chunk; or a call of about_me. */
function completion(callAboutMe = false): Response {
  const call = { delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_about", type: "function", function: { name: "about_me", arguments: "{}" } }] }, finish_reason: null };
  const chunks = [callAboutMe ? call : { delta: { role: "assistant", content: answerText }, finish_reason: null }, { delta: {}, finish_reason: callAboutMe ? "tool_calls" : "stop" }].map((choice) => ({
    id: "boot-completion", object: "chat.completion.chunk", created: 0, model: "openai/gpt-oss-20b", choices: [{ index: 0, ...choice }],
    ...(choice.finish_reason === null ? {} : { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
  }));
  return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.href === "https://relay.boot.invalid/asker-roles") return roles.fetch(input, init);
  if (url.origin === rcOrigin) return rc.fetch(input, init);
  if (url.href === groqCompletions) {
    seen.groq += 1;
    // The route's own key from its file, never an OpenRouter one.
    seen.groqAuthorized &&= new Headers(init?.headers).get("authorization") === `Bearer ${process.env["BOOT_TEST_GROQ_KEY"] ?? ""}`;
    if (askAboutMe && seen.groq === 2) {
      const messages = (JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { messages?: { role: string; content?: unknown }[] }).messages ?? [];
      const result = messages.find((message) => message.role === "tool")?.content;
      try { aboutMe = typeof result === "string" ? JSON.parse(result) : result; } catch { aboutMe = result; }
    }
    return Promise.resolve(completion(askAboutMe && seen.groq === 1));
  }
  seen.refused.push(url.origin === "https://api.groq.com" ? `${url.origin}${url.pathname}` : url.origin);
  return Promise.reject(new TypeError("fetch failed"));
});

// The host opens its live connection with `new WebSocket(url)`; a constructor that returns an object gives that object.
function BootSocket(url: string) { return rc.socket(url); }
(globalThis as { WebSocket: unknown }).WebSocket = BootSocket;

/** One request to a server main.ts bound: its status and JSON body. A transport failure stays a fixed outcome. */
function call(port: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve) => {
    const req = httpRequest({ hostname: "127.0.0.1", port: Number(port), path, method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (part: Buffer) => { chunks.push(part); });
      res.on("end", () => {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; } catch { parsed = { outcome: "unreadable" }; }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on("error", () => { resolve({ status: 0, body: { outcome: "request-failed" } }); });
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

/** GET /healthz on the server main.ts bound, retried until it answers. */
function readHealth(port: string): Promise<{ status: number; body: unknown }> {
  const once = () => call(port, "GET", "/healthz");
  return (async () => {
    let last: { status: number; body: unknown } = { status: 0, body: { outcome: "request-failed" } };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      last = await once();
      if (last.status !== 0) return last;
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    }
    return last;
  })();
}

/** Polls until `done` holds or `ms` pass; whether it held. */
async function until(done: () => boolean | Promise<boolean>, ms = 20_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => { setTimeout(resolve, 50); })) if (await done()) return true;
  return false;
}

/** One admin request with the operator token; the fixed error of a refusal (admin/http.ts), never the rest of its body. */
async function admin(method: string, path: string, body?: unknown, revision?: number): Promise<{ status: number; error?: string; revision?: number; held?: unknown }> {
  const headers = { authorization: `Bearer ${process.env["BOOT_TEST_ADMIN_TOKEN"] ?? ""}`, ...(revision === undefined ? {} : { "if-match": `"rev-${String(revision)}"` }) };
  const answer = await call(process.env["BOOT_TEST_ADMIN_PORT"] ?? "", method, `/v1/admin${path}`, body, headers);
  const fields = answer.body as { error?: unknown; revision?: unknown; held?: unknown };
  return { status: answer.status, ...(typeof fields.error === "string" ? { error: fields.error } : {}), ...(typeof fields.revision === "number" ? { revision: fields.revision } : {}), held: fields.held };
}

/** The second agent's retirement, once it leaves `retiring`: settled as `retired`, or pending with its fixed reason. */
async function retirement(): Promise<{ held: unknown; revoked: boolean }> {
  let held: unknown;
  await until(async () => { held = (await admin("GET", "/agents/second")).held; return held !== "retiring" && held !== undefined; });
  // A revoked token's /me answers 401 (test/token-agent.ts), as a dead token's does.
  const me = await rc.fetch(`${rcOrigin}/api/v1/me`, { headers: { "X-User-Id": second.id, "X-Auth-Token": second.token } });
  return { held, revoked: me.status === 401 };
}

/** Create, edit and removal of an admin agent through the admin API of the running host, each status in order. */
async function lifecycle(): Promise<Record<string, unknown>> {
  const agent = { agentId: "second", userId: second.id, roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, behaviour: { team: "ledger" } };
  const create = await admin("POST", "/agents", { agent, token: { custody: "sealed-db", value: second.token } });
  if (create.status !== 201) return { create: create.status, createError: create.error };
  const listened = await until(() => rc.liveCount(second.id) > 0);
  const edit = await admin("PATCH", "/agents/second", { agent: { askerScope: { mode: "selected_users", userIds: ["asker-1"] } } }, create.revision);
  if (edit.status !== 200) return { create: create.status, listened, edit: edit.status, editError: edit.error };
  const remove = await admin("DELETE", "/agents/second", undefined, edit.revision);
  if (remove.status !== 200) return { create: create.status, listened, edit: edit.status, remove: remove.status, removeError: remove.error };
  const stopped = await until(() => rc.liveCount(second.id) === 0);
  return { create: create.status, listened, edit: edit.status, remove: remove.status, stopped, ...await retirement() };
}

/** The first agent removed once it listens: /healthz while its retirement is unconfirmed and, held, once it is released. */
async function lastRetired(revision?: number): Promise<Record<string, unknown>> {
  const port = process.env["TOKEN_AGENT_PORT"] ?? "";
  const remove = await admin("DELETE", "/agents/first", undefined, revision);
  if (remove.status !== 200) return { remove: remove.status, removeError: remove.error };
  // Held, the logout has reached the fake; refused, the retirement has settled pending with its reason.
  const unconfirmed = await until(async () => logoutHeld ? logoutReached : (await admin("GET", "/agents/first")).held !== "retiring");
  const during = await call(port, "GET", "/healthz");
  if (!logoutHeld) return { remove: remove.status, unconfirmed, during };
  letLogout();
  const released = await until(async () => (await admin("GET", "/agents/first")).held === "retired");
  return { remove: remove.status, unconfirmed, during, released, after: await call(port, "GET", "/healthz") };
}

const started = Date.now();
const healthOnly = process.env["BOOT_TEST_HEALTHZ"] === "1";
// "draft" creates the first agent as a draft and reports /healthz before and after, with no ask. (A create as
// `disabled` is a mixed change, which the admin API refuses.)
const firstAgent = ["1", "draft", "retire", "skills"].includes(process.env["BOOT_TEST_FIRST_AGENT"] ?? "");
const firstSkills = process.env["BOOT_TEST_FIRST_AGENT"] === "skills";
const firstDraft = process.env["BOOT_TEST_FIRST_AGENT"] === "draft";
const firstRetire = process.env["BOOT_TEST_FIRST_AGENT"] === "retire";
let created: { healthz: unknown; create: number; createError?: string } | undefined;
let firstRevision: number | undefined;
const adminAgent = process.env["BOOT_TEST_ADMIN_AGENT"] === "1" ? "lifecycle" : process.env["BOOT_TEST_ADMIN_SETTLE"] === "1" ? "settle" : undefined;
let asked = false;
let done = false;
let busy = false;
const stop = (timer: ReturnType<typeof setInterval>, body: Record<string, unknown>): void => {
  if (done) return;
  done = true;
  clearInterval(timer);
  process.stdout.write(`${JSON.stringify(body)}\n`);
  if (!holdForMetrics) process.kill(process.pid, "SIGTERM");
};
const timer = setInterval(() => {
  if (done || busy) return;
  busy = true;
  void (async () => {
    try {
      const roomLimit = process.env["BOOT_TEST_ROOM_LIMIT"];
      if (roomLimit !== undefined) {
        const healthz = await call(process.env["TOKEN_AGENT_PORT"] ?? "", "GET", "/healthz");
        if (healthz.status === 0 || (roomLimit === "set" && rc.liveCount(bot.id) === 0)) return;
        const host = await admin("GET", "/host");
        const put = await admin("PUT", "/host/room-ceiling", roomLimit === "set" ? { mode: "listed", rooms: ["room-2"] } : { mode: "none" }, host.revision);
        const listening = roomLimit === "clear" && await until(() => rc.liveCount(bot.id) > 0);
        stop(timer, { event: "boot-test-room-limit", healthz, put, listening });
        return;
      }
      if (firstAgent && created === undefined) {
        const healthz = await call(process.env["TOKEN_AGENT_PORT"] ?? "", "GET", "/healthz");
        if (healthz.status === 0) return;
        if (firstSkills) {
          const skills = await call(process.env["BOOT_TEST_ADMIN_PORT"] ?? "", "GET", "/v1/admin/skills", undefined, { authorization: `Bearer ${process.env["BOOT_TEST_ADMIN_TOKEN"] ?? ""}` });
          const body = skills.body as { healthy?: unknown; agents?: unknown };
          stop(timer, { event: "boot-test-first-skills", healthz, skills: { status: skills.status, healthy: body.healthy, agents: body.agents } });
          return;
        }
        const agent = { agentId: "first", userId: bot.id, username: bot.username, ownerUserId: "owner-1", status: firstDraft ? "draft" : "active", roomScope: { mode: "channels_and_dm", roomIds: ["room-1"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "ledger" } };
        const create = await admin("POST", "/agents", { agent, token: { custody: "sealed-db", value: token } });
        created = { healthz, create: create.status, ...(create.error === undefined ? {} : { createError: create.error }) };
        firstRevision = create.revision;
        if (firstDraft) stop(timer, { event: "boot-test-first-draft", ...created, after: await call(process.env["TOKEN_AGENT_PORT"] ?? "", "GET", "/healthz") });
        return;
      }
      if (!asked && rc.liveCount(bot.id) > 0) {
        asked = true;
        if (firstRetire) {
          stop(timer, { event: "boot-test-first-retire", ...await lastRetired(firstRevision) });
          return;
        }
        if (adminAgent !== undefined) {
          stop(timer, { event: "boot-test-admin-agent", ...adminAgent === "lifecycle" ? await lifecycle() : await retirement() });
          return;
        }
        if (healthOnly) {
          const port = process.env["TOKEN_AGENT_PORT"] ?? "";
          const healthz = port === "" || port === "0" ? { status: 0, body: { outcome: "port-unset" } } : await readHealth(port);
          stop(timer, { event: "boot-test-healthz", healthz });
          return;
        }
        rc.post("asker-1", "room-1", "@boot-bot a synthetic question", { mention: true });
        return;
      }
      const answered = rc.sentBy("room-1", bot.id).some((message) => message.msg.includes(answerText));
      if (!healthOnly && (answered || Date.now() - started > 45_000)) {
        stop(timer, { event: answered ? "boot-test-answered" : "boot-test-timeout", asked, groqCalls: seen.groq, groqAuthorized: seen.groqAuthorized, refusedOrigins: seen.refused, ...(askAboutMe ? { aboutMe } : {}), ...created });
      } else if (healthOnly && Date.now() - started > 45_000) {
        stop(timer, { event: "boot-test-timeout", asked, healthz: { status: 0, body: { outcome: "not-listening" } } });
      }
    } finally {
      busy = false;
    }
  })();
}, 50);
