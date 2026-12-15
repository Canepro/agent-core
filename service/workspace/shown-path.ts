// How a person reads a path in this room's folder (ADR 0070). The engine and the model name the room's folder
// `_room`: a classified target is `_room/<path>` (paths.ts), and the model writes `../_room/<path>` from its
// thread's folder. A person reads neither: a card, a command card and the wording a file call hands the model
// (`tellPeople`) name the file by its path inside the room's folder and say it is in this room's files. A leaf with
// no imports, so the card text (token-agent/approval-blocks.ts) shares it without loading the path fence.

/** The room's folder name on the workspace volume, beside each thread's folder. */
export const roomFolder = "_room";

/** A classified room target (`_room` or `_room/<path>`) as its path inside the room's folder; "" for the folder itself. */
export const roomRelative = (relativePath: string): string =>
  relativePath === roomFolder ? "" : relativePath.startsWith(`${roomFolder}/`) ? relativePath.slice(roomFolder.length + 1) : relativePath;

/** The words a person reads for the room's folder. */
export const roomFilesWords = "this room's files";

/** A file none of whose name can be shown. */
export const unnamedFile = "a file whose name cannot be shown";

/** A file's name as a person is shown it: no backtick, control, format (bidi among them) or line or paragraph separator, at most 200 characters. */
export const shownName = (name: string): string => Array.from(name.replace(/[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")).slice(0, 200).join("");

/**
 * How a person reads a room target's path inside the room's folder (roomRelative): "`notes.md` in this room's files",
 * "this room's files" for the folder itself, or the unnamed file when nothing of a file's name can be shown. Folder or
 * file is decided on the path itself, before any character is left out of the name.
 */
export function inRoomFiles(relative: string): string {
  if (relative === "" || relative === ".") return roomFilesWords;
  const name = shownName(relative);
  return `${name === "" || name === "." || name === ".." ? unnamedFile : `\`${name}\``} in ${roomFilesWords}`;
}
