// An event-stream reply (Streamable HTTP, text/event-stream) as the client checks it before anything is released
// (decision 462). The whole reply is already buffered and size-bounded by the wire. This reads it once, strictly:
// each `message` event's data is one JSON object, at most `maxEvents` of them, and any field, event type or trailing
// partial event the format does not need refuses. The client then releases only the one validated reply to the
// SDK as JSON, so no second parser can read the stream differently from what was scanned here.
import { parseRecord } from "../contract/json-object.ts";

/** At most this many events in one reply stream. */
export const maxEvents = 32;

export function eventMessages(text: string): Record<string, unknown>[] {
  const refused = () => new Error("connection-wire-refused");
  const lines = (text.startsWith("﻿") ? text.slice(1) : text).split(/\r\n|\r|\n/);
  const messages: Record<string, unknown>[] = [];
  let data: string[] | undefined;
  let type = "";
  let events = 0;
  for (const [index, line] of lines.entries()) {
    if (line === "") {
      if (data !== undefined) {
        if (++events > maxEvents || (type !== "" && type !== "message")) throw refused();
        try { messages.push(parseRecord(data.join("\n"))); } catch { throw refused(); }
      }
      data = undefined;
      type = "";
      continue;
    }
    // A partial event at the end of the stream is never dispatched; refusing it keeps one reading.
    if (index === lines.length - 1) throw refused();
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    const raw = colon === -1 ? "" : line.slice(colon + 1);
    const value = raw.startsWith(" ") ? raw.slice(1) : raw;
    if (field === "data") (data ??= []).push(value);
    else if (field === "event") type = value;
    else if (field !== "id" && field !== "retry") throw refused();
  }
  return messages;
}
