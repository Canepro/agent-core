import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { imageType, maxImageBytes } from "../tools/files.ts";
import { imageForModel } from "../tools/image-preparation.ts";
import type { ImageType } from "../tools/visible.ts";
import { currentMatcher, fence, type Fence, fenceHoldsRescanning } from "./registered.ts";

interface Part { kind: "image"; bytes: Buffer; mediaType: ImageType }
export const withheldFile = { kind: "withheld", note: "The file could not be released safely." } as const;

async function strictImage(bytes: Buffer, type: ImageType): Promise<Part | undefined> {
  const image = sharp(bytes, { pages: 1, autoOrient: true, limitInputPixels: 32 * 1024 * 1024 });
  const metadata = await image.metadata();
  if ("image/" + metadata.format !== type) return undefined;
  const { width, height } = metadata.autoOrient;
  let side = Math.max(width, height);
  while (side >= 1) {
    const scaled = image.clone().resize({ width: side, height: side, fit: "inside", withoutEnlargement: true });
    const jpeg = type === "image/jpeg";
    const encoded = await (jpeg ? scaled.jpeg() : scaled.png()).toBuffer();
    if (encoded.length <= maxImageBytes) return { kind: "image", mediaType: jpeg ? "image/jpeg" : "image/png", bytes: encoded };
    side = Math.floor(side / 2);
  }
  return undefined;
}
/** Where an image came from: a file tool's named download, or the paired app's file callback. */
export type ImageSource = "file-tool" | "callback";
/** Who an image is released to, from trusted execution state: the owning pairing, the run and the purpose. */
export interface ImageScope { readonly pairing: string; readonly run: string; readonly purpose: string }
interface Release { readonly source: ImageSource; readonly type: ImageType; readonly fence: Fence }
const imageDigest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const active = new AsyncLocalStorage<ImageVerifier>();

/**
 * One run's image verifier, the only place an image is released to the model (design 2b section 6). `verify`
 * scans the received bytes, decodes them within the pixel limit, re-encodes them as PNG or JPEG without metadata,
 * comments or profiles (sharp writes none unless asked), cuts them to the size limit, scans the result, and keeps
 * a private record of the released digest with its source, type and the generation fence it was made under, scoped
 * to this run (registered.ts `fence`). `accepts` holds only inside this run's own context (`withImages`), for the
 * exact released bytes, the same type, a fence that still holds and, when given, the same source. Nothing outside
 * this class can add to the record. Both `verify` and `accepts` rescan the bytes with `currentMatcher()`.
 */
export class ImageVerifier {
  readonly scope: ImageScope;
  readonly #released = new Map<string, Release>();
  readonly #fenceScope: string;
  constructor(scope: ImageScope) {
    this.scope = Object.freeze({ ...scope });
    this.#fenceScope = JSON.stringify(["image", scope.pairing, scope.run, scope.purpose]);
  }
  async verify(bytes: Buffer, type: ImageType, source: ImageSource, options: { upscale?: boolean } = {}): Promise<{ bytes: Buffer; mediaType: ImageType } | undefined> {
    const stamped = fence(this.#fenceScope);
    const received = Buffer.from(bytes);
    if (imageType(received) !== type || currentMatcher().has(received)) return undefined;
    const prepared = options.upscale ? await imageForModel(received, type) : { bytes: received, mediaType: type };
    const part = await strictImage(prepared.bytes, prepared.mediaType).catch(() => undefined);
    if (part?.kind !== "image") return undefined;
    if (!fenceHoldsRescanning(stamped, this.#fenceScope) || currentMatcher().has(part.bytes)) return undefined;
    this.#released.set(imageDigest(part.bytes), { source, type: part.mediaType, fence: stamped });
    return { bytes: part.bytes, mediaType: part.mediaType };
  }
  accepts(bytes: Uint8Array, type: string, source?: ImageSource): boolean {
    const release = this.#released.get(imageDigest(bytes));
    return active.getStore() === this && release?.type === type && (source === undefined || release.source === source)
      && fenceHoldsRescanning(release.fence, this.#fenceScope) && !currentMatcher().has(bytes);
  }
}
/** Runs `work` with `verifier` as the run's image verifier; the request processors and the model fetch use it. */
export function withImages<T>(verifier: ImageVerifier, work: () => T): T { return active.run(verifier, work); }
/** The current run's image verifier, or undefined outside a run. */
export const activeImages = () => active.getStore();
