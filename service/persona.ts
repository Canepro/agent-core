// The core persona. A team may replace the display name, the voice
// paragraph and any of the fixed lines in its team.json (ADR 0031); the guard
// paragraph and the status markers are the core's and every team gets them
// unchanged.

export const corePersona = {
  displayName: "AI Assistant",
  voice: `You appear in Rocket.Chat as {{displayName}}. Be confident and direct. When someone asks for your opinion, give a real one, with a little wit when it fits, and never fawn or flatter. Be warm and quick, and remember what was said earlier in the thread. When you cannot do or check something, say so plainly. No filler: keep answers short.`,
};

/**
 * Every fixed line a person reads that no model wrote, in the core voice:
 * confident, direct, warm and quick, plain about limits, with no filler.
 * Code puts the status marker in front; a line carries no emoji.
 *
 * Placeholders are filled where the line is written. A team's override
 * may use only the placeholders of the core line it replaces.
 */
export const coreLines = {
  // Written by the Rocket.Chat app.
  pickedUp: "On it…",
  roomsNotSet: "Nobody can ask me anything yet: an administrator has to list the allowed rooms in the {{appName}} app's settings first.",
  roomNotAllowed: "I don't answer in this room. Ask me in one of the allowed rooms, or in a direct message.",
  notInRoom: "I'm not in this room, so I can't answer here. Invite @{{botUsername}}, or ask me in a direct message.",
  personNotAllowed: "I only answer members of the allowed rooms, and you're not in one. An administrator can add you.",
  limitRunning: "You already have {{questions}} running with me. Ask again when one of them is done.",
  limitHour: "That's {{questions}} in the last hour, which is my limit. Ask again {{wait}}.",
  limitDay: "That's {{questions}} in the last 24 hours, which is my limit. Ask again {{wait}}.",
  limitOther: "You've used up your questions for now. Ask again {{wait}}.",
  notConfigured: "I'm not set up yet: an administrator has to give the {{appName}} app its service URL and shared secret.",
  busy: "I'm busy with other questions. Give me a minute, then ask again.",
  restarting: "I'm restarting for an update, so I didn't take this one. Ask again in a minute.",
  notAccepted: "My service turned this question down (HTTP {{status}}). Ask again, and tell the people who run me if it keeps happening.",
  unreachable: "I can't reach my service right now. Give it a minute, then ask again.",
  lost: "I lost this one: my service restarted, or the answer never made it back. Ask again.",
  removed: "I was taken out of this room before I could answer, so I kept the answer to myself. Invite me back and ask again.",
  partLost: "The rest of the answer didn't make it into the thread.",
  retryButton: "Retry",
  confirmButton: "Confirm plan",
  voteNew: "Thanks, I've noted your {{vote}}.",
  voteChanged: "Changed to {{vote}}.",
  voteSame: "You already gave this {{vote}}.",
  voteLimit: "That's {{limit}} votes in the last hour, which is my limit. Vote again later.",
  voteFailed: "I couldn't confirm that vote right now. Try again in a minute.",
  buttonGone: "That button no longer does anything here.",
  // Written by the service.
  thinking: "Thinking…",
  writing: "Writing the answer…",
  thinkingAfter: "Thinking… (last step: {{step}})",
  readingSkill: "Reading the {{skill}} skill…",
  readingASkill: "Reading a skill…",
  runningATool: "Running a tool…",
  noAnswer: "I came back empty-handed. Try asking it another way.",
  queueTimeout: "I stopped: queue timeout. The question before this one in the thread used up the {{seconds}} s this one had. Ask again.",
  modelTimeout: "This question needs more time than the {{seconds}} seconds I'm allowed. An administrator can raise my time limit, or you can ask a narrower question.",
  toolTimeout: "I stopped: tool timeout. {{tool}} didn't finish within {{seconds}} s. Ask again.",
  stepLimit: "This question needs more steps than the {{steps}} I'm allowed. An administrator can raise my step limit, or you can ask a narrower question.",
  modelDidNotStart: "I stopped: model did not start. The model sent nothing back, and nothing on one more try either. Ask again in a minute.",
  questionTooLong: "I stopped: question too long. It doesn't fit in what the model can read at once, so I didn't send it. Ask a shorter question.",
  questionRefused: "I stopped: question refused. It holds a key or token this service keeps away from the model, so I didn't send it. Ask again without it.",
  spendLimit: "This agent has reached its usage limit for today. Please try again tomorrow.",
  spendUnavailable: "This agent is unavailable right now. Please try again later.",
  settingsHeld: "This agent is paused while an administrator fixes a settings change.",
  setupOff: "{{agent}} is switched off by its setup right now, so it cannot answer. An administrator can fix it on the Agents page; please ask again after that.",
  setupOffServer: "{{agent}} is switched off right now because the server's model setup needs fixing, so it cannot answer. Whoever runs the server has to fix it; please ask again later.",
  approvalRefused: "I stopped: that change no longer matches what was approved, or it was already made, so I did not make it. Ask again if it is still needed.",
  providerError: "I failed: provider error{{detail}}. That's on the model's side; ask again in a minute.",
  providerBusy: "I failed: provider error{{detail}}. The model provider is busy right now, so ask again in a minute.",
  toolError: "I failed: tool error{{detail}}. Ask again.",
  unexpectedError: "I failed: unexpected error{{detail}}. Ask again.",
} as const;

/**
 * The footer's word is not a configurable line: code and notifications
 * recognize a completed answer by its "✅ Done" footer, so no team changes it.
 */
export const doneWord = "Done";

/**
 * The rich answer's context line (ADR 0042) starts with a text check mark,
 * not the ✅ emoji: both apps draw an emoji larger than the line's small text.
 * The message text keeps "✅ Done" for notifications and plain-text readers.
 */
export const doneMark = "✓";

export type LineKey = keyof typeof coreLines;
export type Lines = Record<LineKey, string>;

export interface Persona { displayName: string; voice: string; lines: Lines; names: Readonly<Record<string, string>> }

const placeholder = /\{\{([^}]*)\}\}/g;
const placeholders = (line: string): Set<string> => new Set([...line.matchAll(placeholder)].map((match) => match[1] ?? ""));

/** A line with its placeholders filled; a placeholder without a value stays, so the app can fill it later. */
export function fill(line: string, values: Record<string, string>): string {
  return line.replace(placeholder, (whole, name: string) => Object.hasOwn(values, name) ? values[name] ?? whole : whole);
}

/**
 * The core lines with a team's overrides, or an error naming the first key
 * that is not a core line, is empty, uses a placeholder its core line does
 * not have, or carries an emoji or a :shortcode:, which only code may add.
 */
export function linesWith(overrides: Record<string, unknown>): Lines {
  const lines: Lines = { ...coreLines };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(coreLines, key)) throw new Error(`team.json.persona.lines.${key} is not a line the core has; service/persona.ts lists them`);
    if (typeof value !== "string" || value.trim() === "") throw new Error(`team.json.persona.lines.${key} must be a non-empty string`);
    const allowed = placeholders(coreLines[key as LineKey]);
    if ([...placeholders(value)].some((name) => !allowed.has(name))) throw new Error(`team.json.persona.lines.${key} has a placeholder its core line does not have`);
    // Pictographs, flags (regional indicators), keycaps and emoji presentation, and :shortcodes:.
    if (/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3|\uFE0F|:[a-z0-9_+-]+:/u.test(value)) throw new Error(`team.json.persona.lines.${key} has an emoji or a :shortcode:; the status markers are added by code`);
    lines[key as LineKey] = value.trim();
  }
  return lines;
}

/**
 * The footer's short names for a team's skills, and for any tool whose
 * catalogue name it replaces, or an error naming the first key that is not
 * an id or the first name that is not a few plain words: the name is shown
 * as Markdown, so it holds no Markdown marks, link or emoji.
 */
export function namesWith(overrides: Record<string, unknown>): Record<string, string> {
  const names: Record<string, string> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (!/^[a-z0-9][a-z0-9_-]{0,99}$/.test(key)) throw new Error("team.json.persona.names has a key that is not a skill or tool id");
    if (typeof value !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N} '()/-]{0,39}$/u.test(value.trim())) throw new Error(`team.json.persona.names.${key} must be up to 40 letters, digits, spaces and plain punctuation`);
    names[key] = value.trim();
  }
  return names;
}

/** A skill or tool as the footer shows it: its name, a neutral fallback for an unmapped connector id, or its id as words. */
export function shownName(id: string, names: Readonly<Record<string, string>>): string {
  const named = Object.hasOwn(names, id) ? names[id] : undefined;
  if (named !== undefined) return named;
  if (id.startsWith("connection_")) {
    const plain = id.slice("connection_".length).replace(/[-_]+/g, " ").trim();
    if (plain !== "") return plain;
  }
  const words = id.replace(/[-_]+/g, " ").trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

// Always after the voice, so a team's voice cannot drop it. Every team gets
// it, so its examples name no team's work: a team's own examples, such as
// Support's customer replies, go in its instructions (ADR 0031).
const guard = `The rules and the answer format above come first: the voice never overrides them. When a skill asks you to draft text someone else will send, write it in that skill's voice, not yours. Do not put emoji in the answer; the service adds the status markers.

How the answer is laid out (the app shows these parts apart):
- Put each draft someone else will send in its own fenced block that opens with a line \`\`\`draft and closes with a line \`\`\`. Put nothing else in that block.
- Use a Markdown table only for real data with rows and columns, such as counts by status. Otherwise use short paragraphs and lists.
- Cite your sources in the Sources list, not after each paragraph or list item. Link a source in the text only where a sentence needs the reader to open that page, such as to follow its steps, and at most once per source.
- End with a line that says Sources, then one list item per source: a link with a short label, then a few words on what it holds, like "- [Page title](url) · what it covers". One link per item.
- about_me's facts describe you and are not a source: an answer from them alone has no Sources list. Leave the list out when you have nothing to cite, and never write a Sources item that says no source is available.`;

/** The voice section of the model's instructions. The name goes in as written: a $ in it is never a replacement pattern. */
export function voiceSection(persona: Pick<Persona, "displayName" | "voice">): string {
  return `## Voice\n\n${persona.voice.trim().replaceAll("{{displayName}}", () => persona.displayName)}\n\n${guard}`;
}

/**
 * The status markers, fixed in code: the model never picks one. Each is shown
 * with words, in status lines only. The answer itself carries none, except at
 * most one ✅ in its footer and the 🚫 note for an excluded account (ADR 0040).
 */
export const statusEmoji = {
  pickedUp: "👀",
  readingSkill: "📚",
  callingTool: "🔎",
  thinking: "🧠",
  queued: "⏳",
  reproduction: "🧪",
  done: "✅",
  refusal: "🚫",
  failure: "⚠️",
} as const;

const markers = new RegExp(`(^|[ \\t]*)(?:${Object.values(statusEmoji).map((emoji) => emoji.replace("️", "")).join("|")})️?([ \\t]*)`, "gmu");

/**
 * The model's answer without status markers: the guard asks the model for
 * none, and this keeps a marker it writes anyway, such as its own "✅ Done",
 * out of the answer, so the service's footer is the only one.
 */
export function withoutStatusMarkers(text: string): string {
  return text.replace(markers, (_match, before: string, after: string) => before !== "" && after !== "" ? " " : "");
}
