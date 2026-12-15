import { expect, it } from "vitest";
import { zip } from "../test/documents.ts";
import { unpack } from "./unpack.ts";

const skill = { name: "guide/SKILL.md", data: "---\nname: guide\ndescription: Read a guide.\n---\n\nCheck the index.\n" };
const read = (bytes: Uint8Array) => unpack({ skill: true, bytes });

it("refuses the whole skill in the child for links, ambiguous paths and excess entries or bytes", async () => {
  const link = zip([skill]);
  link.writeUInt32LE(0xa1ff0000, link.readUInt32LE(link.length - 6) + 38);
  const large = Buffer.alloc(2 << 20);
  for (const bytes of [
    link, zip([skill, skill]), zip([skill, { name: "guide/../escape", data: "" }]),
    zip([skill, ...Array.from({ length: 256 }, (_, i) => ({ name: `guide/${i}`, data: "" }))]),
    // The stored Markdown alone puts this over the total. All individual files fit.
    zip([{ ...skill, store: true }, ...Array.from({ length: 4 }, (_, i) => ({ name: `guide/${i}`, data: large }))]),
  ]) expect(await read(bytes)).toEqual({ error: "skill-archive-refused" });
});

it("checks the directory name and scans even binary attachments before returning any files", async () => {
  expect(await read(zip([{ ...skill, name: "wrong/SKILL.md" }]))).toEqual({ error: "skill-invalid" });
  expect(await read(zip([skill, { name: "guide/assets/a.bin", data: Buffer.from("\0Bearer " + "X".repeat(48)) }]))).toEqual({ error: "skill-holds-secret" });
});
