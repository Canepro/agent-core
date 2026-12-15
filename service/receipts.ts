import { isPlainName } from "./sql-name.ts";
import type { Sql } from "./ledger.ts";
import type { EffectiveSet } from "./capabilities.ts";

export interface Receipt {
  replyId: string; runId: string; at: string; release: string; skillsCommit: string | null;
  effective: EffectiveSet; firstUsedAt: string | null;
}
export interface Receipts {
  write(receipt: Omit<Receipt, "at" | "firstUsedAt">, signal?: AbortSignal): Promise<void>;
  find(replyId: string): Promise<Receipt | undefined>;
  firstUsed(fingerprint: string): Promise<string | undefined>;
  sweep(): Promise<number>;
}

function tables(schema: string): { receipts: string; choices: string } {
  if (!isPlainName(schema)) throw new Error("the receipt schema must be a plain identifier");
  return { receipts: `"${schema}"."agent_core_run_receipts"`, choices: `"${schema}"."agent_core_choice_first_use"` };
}

/** A read-only operator query: opening it creates no table or history. */
export async function readReceipt(sql: Pick<Sql, "manyOrNone">, schema: string, replyId: string): Promise<Receipt | undefined> {
  const rows = await sql.manyOrNone<{ receipt: Receipt }>(`select receipt from ${tables(schema).receipts} where reply_id = $1`, [replyId]);
  const found = rows[0]?.receipt;
  return found === undefined ? undefined : { ...found, at: new Date(found.at).toISOString(), firstUsedAt: found.firstUsedAt === null ? null : new Date(found.firstUsedAt).toISOString() };
}
