import { agentRecord, type AgentRecord, type CurrentAgentRead } from "../contract/builder.ts";

/** Rocket.Chat's read side for contract tests. Omitting the version reads the public state. */
export function fakeAgentRecordSource(records: readonly AgentRecord[]) {
  const versions = new Map<string, Map<number, AgentRecord>>();
  const current = new Map<string, AgentRecord>();
  for (const input of records) {
    const record = agentRecord.parse(input);
    const byVersion = versions.get(record.id) ?? new Map<number, AgentRecord>();
    if (byVersion.has(record.version)) throw new Error("duplicate agent version");
    byVersion.set(record.version, record);
    versions.set(record.id, byVersion);
    if (record.status !== "draft" && (current.get(record.id)?.version ?? 0) < record.version) {
      current.set(record.id, record);
    }
  }
  return {
    readCurrent(id: string, requestId: string): CurrentAgentRead | undefined {
      const head = current.get(id);
      if (head === undefined) return undefined;
      return { contractVersion: head.contractVersion, agentId: id, requestId,
        currentVersion: head.version, checkedAt: new Date().toISOString(), record: structuredClone(head) };
    },
    read(id: string, version?: number): AgentRecord | undefined {
      return structuredClone(version === undefined ? current.get(id) : versions.get(id)?.get(version));
    },
  };
}
