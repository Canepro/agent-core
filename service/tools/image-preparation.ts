import sharp from "sharp";
import { maxImageBytes } from "./files.ts";
import type { ImageType } from "./visible.ts";

/** An image whose longest side is under this many pixels goes to the model at twice its size (#140). */
const upscaleBelow = 1600;

// libvips would otherwise keep decoded customer images in its operation cache.
sharp.cache(false);

/**
 * The image as the model gets it. At its own size a model misreads small
 * text: Luna read a 800x450 screenshot's SYNTH-PUSH-4031 as SYNTH-PUSH-401
 * even at high detail, and read it right at 1600x900 (#140). So an image
 * whose longest side, after its EXIF orientation, is under upscaleBelow is
 * sent at twice its width and height, enlarged with a cubic interpolator, as
 * a PNG, or as a JPEG when it came as one and that is smaller. An animated image keeps
 * its first frame. Any other image, one that does not decode, or one whose
 * result would pass maxImageBytes is sent as it came.
 */
export async function imageForModel(bytes: Buffer, mediaType: ImageType): Promise<{ bytes: Buffer; mediaType: ImageType }> {
  const original = { bytes, mediaType };
  try {
    // Both checks read the header's dimensions: the pixel limit stops libvips decoding more than 1,600 by 1,600
    // pixels, and the side check sends a larger image as it came.
    const image = sharp(bytes, { autoOrient: true, limitInputPixels: upscaleBelow * upscaleBelow });
    const { width, height } = (await image.metadata()).autoOrient;
    if (Math.max(width, height) >= upscaleBelow) return original;
    const resized = image.resize(width * 2, height * 2, { kernel: "cubic" });
    let result = { bytes: await resized.clone().png().toBuffer(), mediaType: "image/png" as ImageType };
    if (mediaType === "image/jpeg") {
      const jpeg = await resized.clone().jpeg({ quality: 90 }).toBuffer();
      if (jpeg.byteLength < result.bytes.byteLength) result = { bytes: jpeg, mediaType };
    }
    return result.bytes.byteLength <= maxImageBytes ? result : original;
  } catch {
    return original;
  }
}
