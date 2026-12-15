import { readSealedFile, SealedFileError } from "../consumers/sealed-file.ts";
import { registerDerived } from "../secrets/registered.ts";
import { SettingError } from "../setting-error.ts";
import { deriveRequestKey, deriveResponseKey } from "./protocol.ts";

// The shared runner secret, read by the runner and by the engine through the same sealed-file custody: a regular file
// only its owner may read, at least 32 characters. The value and both keys derived from it are registered with the log
// scanner before they are returned, so no log line can carry any of them.

/** The secret's two directional keys; `setting` names the file's setting in a refusal, never the path or the value. */
export function readSecret(path: string, setting = "SANDBOX_RUNNER_SECRET_FILE"): { requestKey: string; responseKey: string } {
  let value: string;
  try {
    value = readSealedFile(path, (text) => text.length >= 32).value;
  } catch (error) {
    if (error instanceof SealedFileError) throw new SettingError([setting], `setting-invalid: ${setting}`);
    throw error;
  }
  const keys = { requestKey: deriveRequestKey(value), responseKey: deriveResponseKey(value) };
  registerDerived("sandbox-runner", value);
  registerDerived("sandbox-runner", keys.requestKey);
  registerDerived("sandbox-runner", keys.responseKey);
  return keys;
}
