import { activeImages, withheldFile } from "../secrets/attachments.ts";
import { dataNote, type FileBudget, type FileMeta, takeImage } from "./files.ts";
import { imageForModel } from "./image-preparation.ts";
import type { ImageType, ToolImage } from "./visible.ts";

export { imageForModel } from "./image-preparation.ts";

/**
 * The model's view of an image read: its metadata, the image (imageForModel)
 * and the note. The caller has checked the bytes are an image of an allowed
 * type and taken the read. Unless the caller took the image slot before it
 * downloaded (`taken`), it is taken here, or the image is refused when the
 * question has looked at its last one. The budget counts the bytes read.
 */
export async function imageResult(meta: FileMeta, bytes: Buffer, mediaType: ImageType, budget: FileBudget, taken = false): Promise<Record<string, unknown>> {
  const over = taken ? undefined : takeImage(budget);
  if (over !== undefined) return { error: over, file: meta };
  budget.bytes += bytes.byteLength;
  const images = activeImages();
  const sent = images ? await images.verify(bytes, mediaType, "file-tool", { upscale: true }) : await imageForModel(bytes, mediaType);
  if (!sent || (images && !images.accepts(sent.bytes, sent.mediaType, "file-tool"))) return { file: meta, withheld: withheldFile.note };
  return { file: meta, image: { kind: "image", mediaType: sent.mediaType, data: sent.bytes.toString("base64") } satisfies ToolImage, note: `${dataNote} The image follows as an image part.` };
}
