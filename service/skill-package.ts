// ADR 0079, section 4. Both the folder packer and the unpack worker enforce these limits.
export const skillLimits = { wire: 2 << 20, total: 8 << 20, file: 2 << 20, markdown: 256 << 10, entries: 256, depth: 8 } as const;
export const skillName = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const skillSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const skillArchiveRefusals = ["skill-archive-refused", "skill-invalid", "skill-holds-secret", "skill-needs-invalid"] as const;
export type SkillArchiveRefusal = (typeof skillArchiveRefusals)[number];
export interface SkillFile { path: string; bytes: Uint8Array }
export interface SkillPinRef { name: string; sha256: string }
