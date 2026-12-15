import { crc32, deflateSync } from "node:zlib";

function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

// A blank 1280 by 800 RGBA image, one filter byte per row.
export const png = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", Buffer.from("00000500000003200806000000", "hex")),
  chunk("IDAT", deflateSync(Buffer.alloc(800 * (1280 * 4 + 1)))), chunk("IEND", Buffer.alloc(0)),
]);
