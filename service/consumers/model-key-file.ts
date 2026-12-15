// A model route's key from a sealed file (AGENT_CORE_MODEL_API_KEY_FILE), read by the engine's one secret-file reader
// (consumers/sealed-file.ts): pinned to its own folder, so a Kubernetes Secret volume's links work and a link out of
// the folder does not, opened without following a last link, and taken only when its owner alone may read it or
// kubelet delivered it into a pod with an fsGroup. The value must be one printable key of at least
// MODEL_KEY_MIN_LENGTH characters; it is sealed at once and never enters process.env. Start-up and every later
// refresh read through readModelKeyFile alone, so both apply the same rule. Refusals carry a fixed code, never the
// value.

import { seal, type Secret } from "../secrets/types.ts";
import { readSealedFile, SealedFileError, type SealedFileStamp } from "./sealed-file.ts";

export { sameSealedFile as sameModelKeyFile, sealedFileStamp as modelKeyFileStamp, type SealedFileStamp as ModelKeyFileStamp } from "./sealed-file.ts";

/** The shortest value accepted: every provider key this route takes is longer. */
const MODEL_KEY_MIN_LENGTH = 16;

export type ModelKeyFileRefusal =
  | "model-key-file-path" | "model-key-file-missing" | "model-key-file-outside" | "model-key-file-not-file"
  | "model-key-file-open" | "model-key-file-too-large" | "model-key-file-unusable";

export class ModelKeyFileError extends Error {
  override name = "ModelKeyFileError";
  readonly reason: ModelKeyFileRefusal;
  constructor(reason: ModelKeyFileRefusal) { super(reason); this.reason = reason; }
}

/** Reads and seals the key in the file, with the stamp of what was read; refuses with a ModelKeyFileError. */
export function readModelKeyFile(path: string): { readonly credential: Secret; readonly stamp: SealedFileStamp } {
  try {
    const { value, stamp } = readSealedFile(path, (text) => text.length >= MODEL_KEY_MIN_LENGTH && /^[\x21-\x7e]+$/.test(text));
    return { credential: seal(value), stamp };
  } catch (error) {
    if (error instanceof SealedFileError) throw new ModelKeyFileError(`model-key-file-${error.reason}`);
    throw error;
  }
}
