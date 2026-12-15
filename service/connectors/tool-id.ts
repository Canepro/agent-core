// The id a connector tool has in a page agent's record and in the seat catalogue: the same id the run gives the
// model tool (service/connections/runtime-tools.ts connectionToolId). No imports, so the seat rule can read it.

/** `connection_<connector>_<tool>`, lower case, with dashes and dots as underscores, as a record's tool ids are. Two
 * pairs can meet on one id (`getIssue` and `get_issue`); the registry refuses to approve the second. */
export function connectorToolId(connector: string, tool: string): string {
  return `connection_${connector.replaceAll("-", "_")}_${tool.toLowerCase().replace(/[.-]/g, "_")}`;
}

/** Plain display label `<connector>: <tool words>` from approved connector and tool metadata. */
export function connectorToolLabel(connector: string, tool: string): string {
  const words = tool.replace(/[-_.]+/g, " ").trim();
  return words === "" ? connector : `${connector}: ${words}`;
}

/** Whether `toolId` names a connector tool rather than a catalogue tool (none of which starts so). */
export function isConnectorToolId(toolId: string): boolean {
  return toolId.startsWith("connection_");
}
