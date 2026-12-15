import type { Context } from "../catalogue.ts";
import { type Answer, Usage } from "../output.ts";
import { driverOf, step } from "../shared.ts";

/** The immutable capability receipt for one answer; no customer or conversation text. */
export async function run(context: Context): Promise<Answer> {
  const [replyId = ""] = context.args;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(replyId)) throw new Usage("receipt takes a reply id");
  const receipt = await step(driverOf(context), "receipt")(replyId);
  return receipt === undefined
    ? { state: "ATTENTION", answer: "No retained receipt matches this reply id", receipt: null }
    : { state: "OK", answer: "The capabilities frozen for this question", receipt, evidence: [JSON.stringify(receipt)] };
}
