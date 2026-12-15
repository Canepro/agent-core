import { randomUUID } from "node:crypto";
import { PostgresStore } from "@mastra/pg";
import pg from "pg";

/** Real memory and workflow stores for a test. A restarted service can open the same schema. */
export function workflowDatabases(connectionString: string | undefined, prefix: string) {
  const opened: { storage: PostgresStore; schema: string }[] = [];
  return {
    database: async (schema = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`) => {
      if (connectionString === undefined) throw new Error("missing test database");
      const storage = new PostgresStore({ id: "agent-core", connectionString, schemaName: schema });
      opened.push({ storage, schema });
      // Process-startup tests cover the full store.
      const { memory, workflows, threadState, workflowDefinitions } = storage.stores;
      storage.stores = { memory, workflows, threadState, workflowDefinitions };
      await storage.init();
      return { storage, schema };
    },
    close: async () => {
      if (opened.length === 0) return;
      // Mastra can still be settling a workflow after its final callback. A schema drop
      // can deadlock with that query, including a query from a second copy of the service.
      await Promise.all(opened.map(({ storage }) => storage.close()));
      const admin = new pg.Client({ connectionString });
      await admin.connect();
      try {
        for (const schema of new Set(opened.map((db) => db.schema))) {
          await admin.query(`drop schema if exists ${pg.escapeIdentifier(schema)} cascade`);
        }
        opened.length = 0;
      } finally {
        await admin.end();
      }
    },
  };
}
