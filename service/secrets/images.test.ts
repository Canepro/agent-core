import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { scanPrompt } from "../processors.ts";
import { newFileBudget } from "../tools/files.ts";
import { imageResult } from "../tools/images.ts";
import { imageSourceKey } from "../tools/visible.ts";
import { ImageVerifier, withImages } from "./attachments.ts";
import { endServing, publishInstallation, publishServing, registerDerived } from "./registered.ts";

const scope = { pairing: "agent-alpha", run: "run-1", purpose: "answer" };
const jpegWithExif = () => sharp({ create: { width: 12, height: 9, channels: 3, background: "blue" } }).withExif({ IFD0: { Copyright: "synthetic-exif-marker" } }).jpeg().toBuffer();
const png = (colour: string) => sharp({ create: { width: 8, height: 6, channels: 3, background: colour } }).png().toBuffer();

it("re-encodes without metadata and holds a release only for those bytes, in its own run", async () => {
  const original = await jpegWithExif();
  const images = new ImageVerifier(scope);
  const released = await withImages(images, () => images.verify(original, "image/jpeg", "file-tool"));
  if (!released) throw new Error("not verified");
  expect((await sharp(released.bytes).metadata()).exif).toBeUndefined();
  expect(released.bytes.includes("synthetic-exif-marker")).toBe(false);
  expect(withImages(images, () => images.accepts(released.bytes, "image/jpeg"))).toBe(true);
  expect(withImages(images, () => images.accepts(original, "image/jpeg"))).toBe(false);
  // The same release, asked from another run's context or from outside any run, holds nothing.
  expect(withImages(new ImageVerifier({ ...scope, run: "run-2" }), () => images.accepts(released.bytes, "image/jpeg"))).toBe(false);
  expect(images.accepts(released.bytes, "image/jpeg")).toBe(false);
  await withImages(images, async () => {
    // An unverifiable binary is not released.
    const broken = Buffer.concat([original.subarray(0, 16), Buffer.from("synthetic broken image")]);
    expect(await images.verify(broken, "image/jpeg", "file-tool")).toBeUndefined();
    // An image whose received bytes hold a registered value is not released; the same image without it was.
    publishInstallation([{ source: "agent:images", values: ["synthetic-registered-in-exif"] }], true);
    const carrying = await sharp({ create: { width: 12, height: 9, channels: 3, background: "blue" } }).withExif({ IFD0: { Copyright: "synthetic-registered-in-exif" } }).jpeg().toBuffer();
    expect(await images.verify(carrying, "image/jpeg", "file-tool")).toBeUndefined();
  });
});

it("lets a file tool's image and an app callback's image reach the SDK only by their own release, in their own run", async () => {
  const tool = await jpegWithExif();
  const attached = await png("green");
  const images = new ImageVerifier(scope);
  const part = (data: Buffer, mediaType: string, fromTool: boolean) => ({ type: "file" as const, data: new Uint8Array(data), mediaType, ...(fromTool ? { providerOptions: { [imageSourceKey]: { source: "file-tool" } } } : {}) });
  const run = (parts: ReturnType<typeof part>[]) => withImages(images, () => {
    const result = scanPrompt.processLLMRequest({ prompt: [{ role: "user", content: parts }] } as unknown as Parameters<typeof scanPrompt.processLLMRequest>[0]);
    return (result.prompt[0]?.content ?? []) as { type: string; data?: Uint8Array; text?: string }[];
  });
  // The callback path: the run's verifier releases the attachment under the callback source.
  const fromCallback = await withImages(images, () => images.verify(attached, "image/png", "callback"));
  if (!fromCallback) throw new Error("callback not released");
  const released = await withImages(images, () => imageResult({ name: "shot.jpg", size: tool.length }, tool, "image/jpeg", newFileBudget())) as { image: { data: string; mediaType: string } };
  const [toolPart, callbackPart, unreleased, tagOnly] = run([
    part(Buffer.from(released.image.data, "base64"), released.image.mediaType, true),
    part(fromCallback.bytes, "image/png", false),
    part(await png("red"), "image/png", false),
    part(tool, "image/jpeg", true),
  ]);
  // The tool's released bytes, presented as a callback's image: the release is for another source.
  const [wrongSource] = run([part(Buffer.from(toolPart?.data ?? []), released.image.mediaType, false)]);
  // The clean neighbours from each download path reach the SDK; the tool's image as its re-encoded bytes.
  expect(toolPart?.type).toBe("file");
  expect(Buffer.from(toolPart?.data ?? []).includes("synthetic-exif-marker")).toBe(false);
  expect(callbackPart).toMatchObject({ type: "file" });
  // An image no source released, and a tool's bytes presented as a callback's, are withheld.
  expect(tagOnly, "a tag is not a release").toMatchObject({ type: "text" });
  expect(unreleased).toMatchObject({ type: "text" });
  expect(wrongSource).toMatchObject({ type: "text" });
});

it("releases a file tool's image where the tool reads it, so the stored result holds only the released bytes", async () => {
  const original = await jpegWithExif();
  const images = new ImageVerifier({ ...scope, run: "run-tool" });
  const meta = { name: "shot.jpg", type: "image/jpeg", size: original.byteLength };
  const result = await withImages(images, () => imageResult(meta, original, "image/jpeg", newFileBudget())) as { image?: { data: string; mediaType: string } };
  const stored = Buffer.from(result.image?.data ?? "", "base64");
  expect(stored.includes("synthetic-exif-marker")).toBe(false);
  expect(await sharp(stored).metadata()).toMatchObject({ width: 24, height: 18, format: "png" });
  expect(withImages(images, () => images.accepts(stored, result.image?.mediaType ?? "", "file-tool"))).toBe(true);
  // Outside a run (the dedicated engine's own loops) the image goes as the tool prepared it.
  const outside = await imageResult(meta, original, "image/jpeg", newFileBudget()) as { image?: { data: string } };
  expect(outside.image?.data).toBeDefined();
  publishInstallation([{ source: "agent:exif", values: ["synthetic-exif-marker"] }], true);
  const withheld = await withImages(images, () => imageResult(meta, original, "image/jpeg", newFileBudget()));
  expect(withheld, "inspect the original metadata").toHaveProperty("withheld");
});

it("withholds a tool result invalidated after verification resolves", async () => {
  const images = new ImageVerifier(scope);
  const original = await png("blue");
  const verify = images.verify.bind(images);
  vi.spyOn(images, "verify").mockImplementation(async (...args) => {
    const released = await verify(...args);
    expect(released).toBeDefined();
    publishInstallation([{ source: "agent:imagehandoff", values: ["synthetic-image-result-generation"] }], true);
    return released;
  });
  const result = await withImages(images, () => imageResult({ name: "shot.png", size: original.length }, original, "image/png", newFileBudget()));
  expect(result).toHaveProperty("withheld");
});

it("checks the complete prompt at release even if a later part invalidates an earlier one", async () => {
  const images = new ImageVerifier(scope);
  await withImages(images, async () => {
    const image = await images.verify(await png("pink"), "image/png", "callback");
    if (!image) throw new Error("fixture image missing");
    const part = { type: "file", mediaType: image.mediaType, data: new Uint8Array(image.bytes) };
    const args = { prompt: [{ role: "user", content: [part, part] }] } as unknown as Parameters<typeof scanPrompt.processLLMRequest>[0];
    expect(scanPrompt.processLLMRequest(args).prompt[0]?.content).toEqual([part, part]);
    const accepts = images.accepts.bind(images);
    vi.spyOn(images, "accepts").mockImplementationOnce(accepts).mockImplementationOnce((...parameters) => {
      publishInstallation([{ source: "agent:prompt", values: ["synthetic-prompt-generation"] }], true);
      return accepts(...parameters);
    });
    expect(() => scanPrompt.processLLMRequest(args), "a mixed-generation prompt cannot be released").toThrow();
  });
});

it("keeps a verified image across unrelated additions but rescans its bytes and refuses after serving ends", async () => {
  const acquisition = "images";
  publishServing({ acquisition, revision: 1, expected: new Map(), grants: [],
    restore: { authoritative: true, acquisition, revision: 1, retired: [] } });
  const images = new ImageVerifier(scope);
  await withImages(images, async () => {
    const original = await sharp({ create: { width: 13, height: 17, channels: 3, background: "blue" } }).png().toBuffer();
    const image = await images.verify(original, "image/png", "callback");
    if (!image) throw new Error("fixture image missing");
    const accepts = () => images.accepts(image.bytes, image.mediaType);
    const pending = images.verify(await png("green"), "image/png", "callback");
    registerDerived("images", "synthetic-unrelated-image");
    expect(accepts()).toBe(true);
    const other = await pending;
    if (!other) throw new Error("unrelated addition interrupted verification");
    // Register the PNG's IHDR tag and dimensions while a second verification is decoding it.
    const decoding = images.verify(original, "image/png", "callback");
    registerDerived("images", image.bytes.subarray(12, 24).toString());
    expect(await decoding).toBeUndefined();
    expect(accepts()).toBe(false);
    expect(images.accepts(other.bytes, other.mediaType)).toBe(true);
    endServing(acquisition);
    expect(images.accepts(other.bytes, other.mediaType)).toBe(false);
  });
});
