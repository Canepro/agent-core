import { jiraReader } from "../consumers/jira.ts";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { JiraSettings } from "../config.ts";
import { noteRead } from "../ledger.ts";
import { asArray, asRecord, clip, failure, type Fetch, HttpError, str } from "./http.ts";
import { sourceRedaction } from "./source-text.ts";

// Read-only Jira tools. The site and API host come from the configuration
// (config.ts), and the model chooses only a JQL query or an issue key, so no
// input can choose a host or a path outside the issue routes. Every request
// is a GET; nothing here writes, and reading an issue does not add it to the
// account's recently viewed list. Every request goes through the access
// ledger's credentialed fetch, and each tool notes the issue keys it
// returns (ADR 0047).

const summaryFields = ["summary", "status", "priority", "assignee", "updated", "issuetype", "project"];

/** An issue key as Jira writes one, such as PROJ-123; nothing else reaches the request path. */
const issueKey = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]{0,49}-[1-9][0-9]{0,11}$/, "an issue key such as PROJ-123").transform((key) => key.toUpperCase());

// ---- Atlassian Document Format to plain text
//
// Jira's v3 API returns descriptions and comment bodies as Atlassian Document
// Format, a JSON tree. The model reads the text, and the caps count text, so
// the tree becomes plain text before anything is cut.

const deepest = 64;
// A code block's line breaks are this character until the text is tidied, so
// the tidying, which drops trailing spaces and blank-line runs, leaves code as written.
const codeBreak = "\uE000";

function render(value: unknown, depth: number): string {
  if (depth > deepest) return "";
  const node = asRecord(value);
  const attrs = asRecord(node["attrs"]);
  const children = Array.isArray(node["content"]) ? node["content"] as unknown[] : [];
  const inner = (separator = "") => children.map((child) => render(child, depth + 1)).join(separator);
  const item = (child: unknown) => render(child, depth + 1).trim().replace(/\n+/g, "\n  ");
  switch (node["type"]) {
    case "text": {
      const text = typeof node["text"] === "string" ? node["text"].replaceAll(codeBreak, "") : "";
      const href = asArray(node["marks"]).map((mark) => str(asRecord(mark["attrs"])["href"])).find((link) => link !== undefined);
      return href === undefined || href === text ? text : `${text} (${href})`;
    }
    case "hardBreak": return "\n";
    case "mention": return str(attrs["text"]) ?? "@someone";
    case "emoji": return str(attrs["text"]) ?? str(attrs["shortName"]) ?? "";
    case "status": return `[${str(attrs["text"]) ?? ""}]`;
    case "date": {
      const time = Number(attrs["timestamp"]);
      return Number.isFinite(time) && Math.abs(time) < 8.64e15 ? new Date(time).toISOString().slice(0, 10) : "";
    }
    case "inlineCard": case "blockCard": case "embedCard": return `${str(attrs["url"]) ?? ""}${node["type"] === "inlineCard" ? "" : "\n\n"}`;
    case "media": case "mediaInline": return "[attachment]";
    case "rule": return "---\n\n";
    case "bulletList": return `${children.map((child) => `- ${item(child)}`).join("\n")}\n\n`;
    case "orderedList": {
      const start = Number.isInteger(attrs["order"]) ? attrs["order"] as number : 1;
      return `${children.map((child, index) => `${String(start + index)}. ${item(child)}`).join("\n")}\n\n`;
    }
    case "taskList": return `${children.map((child) => `- [${asRecord(asRecord(child)["attrs"])["state"] === "DONE" ? "x" : " "}] ${item(child)}`).join("\n")}\n\n`;
    case "decisionList": return `${children.map((child) => `- ${item(child)}`).join("\n")}\n\n`;
    case "tableRow": return `${children.map((child) => render(child, depth + 1).trim().replace(/\s*\n\s*/g, " ")).join(" | ")}\n`;
    case "table": return `${inner()}\n`;
    case "codeBlock": return `\`\`\`\n${inner().replace(/\r?\n/g, codeBreak)}\n\`\`\`\n\n`;
    case "expand": case "nestedExpand": {
      const title = str(attrs["title"]);
      return `${title === undefined ? "" : `${title}\n`}${inner()}\n\n`;
    }
    case "paragraph": case "heading": case "blockquote": case "panel": case "mediaSingle": case "mediaGroup":
      return `${inner()}\n\n`;
    // doc, listItem, tableCell, tableHeader, layouts and anything newer: their content.
    default: return inner();
  }
}

/** The plain text of a Jira rich-text field: Atlassian Document Format, or a plain string as older fields hold. */
export function adfText(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  const text = render(value, 0).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().replaceAll(codeBreak, "\n");
  return text === "" ? undefined : text;
}

export function jiraTools(settings: JiraSettings, fetchImpl: Fetch) {
  const get = jiraReader(settings, fetchImpl);
  const link = (key: string) => `${settings.siteUrl}/browse/${encodeURIComponent(key)}`;

  /**
   * An issue's state and link. The text people write here (the summary, the assignee's name, the project's name) is
   * redacted whole first (source-text.ts), since recordLimits can cut it; a registered value in it withholds the
   * result. One field at a time, as sourceRedaction asks.
   */
  const summary = async (issue: Record<string, unknown>, redaction: ReturnType<typeof sourceRedaction>) => {
    const fields = asRecord(issue["fields"]);
    const status = asRecord(fields["status"]);
    const project = asRecord(fields["project"]);
    const key = str(issue["key"]);
    const title = await redaction.field(str(fields["summary"]));
    const assignee = await redaction.field(str(asRecord(fields["assignee"])["displayName"]));
    const projectName = await redaction.field(str(project["name"]));
    return {
      key, url: key === undefined ? undefined : link(key), summary: title,
      status: str(status["name"]), statusCategory: str(asRecord(status["statusCategory"])["name"]),
      priority: str(asRecord(fields["priority"])["name"]), assignee,
      updated: str(fields["updated"]), issueType: str(asRecord(fields["issuetype"])["name"]),
      project: { key: str(project["key"]), name: projectName },
    };
  };

  const search = createTool({
    id: "jira_search",
    description: "Search Jira issues with JQL. The query must be bounded by a restriction such as project = PROJ, text ~ \"login timeout\" or updated >= -30d; add ORDER BY updated DESC for the newest first. Returns key, summary, status, priority, assignee, last update, issue type, project and link.",
    inputSchema: z.object({
      jql: z.string().trim().min(3).max(1000).describe("A bounded JQL query"),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    execute: async ({ jql, limit }) => {
      try {
        const body = asRecord(await get("/search/jql", { jql, maxResults: String(limit), fields: summaryFields.join(",") }));
        const redaction = sourceRedaction();
        const issues: Awaited<ReturnType<typeof summary>>[] = [];
        for (const issue of asArray(body["issues"]).slice(0, limit)) issues.push(await summary(issue, redaction));
        noteRead("jira", "issue", issues.map((issue) => issue.key));
        return { issues, moreResults: body["isLast"] === false || str(body["nextPageToken"]) !== undefined, ...redaction.counted() };
      } catch (error) {
        if (error instanceof HttpError && error.status === 400) return { error: "Jira refused the query (HTTP 400). Check the JQL: it needs a restriction such as a project, text or date, and field names Jira knows." };
        return failure(error);
      }
    },
  });

  const readIssue = createTool({
    id: "jira_read_issue",
    description: "Read one Jira issue by key, such as PROJ-123: summary, status, priority, assignee, last update, issue type, project, link, the description as text and the latest comments, newest first.",
    inputSchema: z.object({ key: issueKey, comments: z.number().int().min(0).max(10).default(5) }),
    execute: async ({ key, comments }) => {
      const path = `/issue/${encodeURIComponent(key)}`;
      let issue: Record<string, unknown>;
      try {
        issue = asRecord(await get(path, { fields: [...summaryFields, "description", "created"].join(","), updateHistory: "false" }));
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return { found: false, key, status: 404 };
        return failure(error);
      }
      // The issue was read: a failed comment read is reported beside it, not instead of it.
      let page: Record<string, unknown> = {};
      let commentsError: string | undefined;
      if (comments > 0) {
        try {
          page = asRecord(await get(`${path}/comment`, { orderBy: "-created", maxResults: String(comments) }));
        } catch (error) {
          commentsError = failure(error).error;
        }
      }
      noteRead("jira", "issue", [str(issue["key"]) ?? key]);
      const fields = asRecord(issue["fields"]);
      // The summary fields, the rendered description and each comment, with its author's name, are redacted whole
      // before anything is clipped or cut (source-text.ts).
      // One at a time, in the heavy slot when one is large; a source that cannot be read is reported, never cut unread.
      const redaction = sourceRedaction();
      const latest: Record<string, unknown>[] = [];
      let head: Awaited<ReturnType<typeof summary>>;
      let description: string | undefined;
      try {
        head = await summary(issue, redaction);
        for (const comment of asArray(page["comments"]).slice(0, comments)) {
          latest.push({ author: await redaction.field(str(asRecord(comment["author"])["displayName"])), created: str(comment["created"]), body: clip(await redaction.field(adfText(comment["body"])), 3000) });
        }
        description = clip(await redaction.field(adfText(fields["description"])), 8000);
      } catch (error) {
        return failure(error);
      }
      return {
        ...redaction.counted(),
        ...head, created: str(fields["created"]), description,
        commentsTotal: typeof page["total"] === "number" ? page["total"] : undefined, latestComments: latest,
        ...(commentsError === undefined ? {} : { commentsError }),
      };
    },
  });

  return { jira_search: search, jira_read_issue: readIssue };
}
