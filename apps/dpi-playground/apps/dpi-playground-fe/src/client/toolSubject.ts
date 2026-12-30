// The one line a collapsed tool row shows: the argument that tells the calls apart. A file tool's
// path, a shell command, a search pattern; the full input is one click away.

export interface ToolSubject {
  text: string;
  /** A path: the row cuts it from the left, so the file name always shows. */
  path: boolean;
}

const PATH_KEYS = ["path", "file_path", "filePath", "file", "dir", "cwd"];
const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export function toolSubject(args: unknown): ToolSubject {
  if (typeof args === "string") return { text: firstLine(args), path: false };
  const a = asRecord(args);
  const command = str(a.command) ?? str(a.cmd);
  if (command) return { text: firstLine(shellCore(command)), path: false };
  const path = PATH_KEYS.map((k) => str(a[k])).find(Boolean);
  const pattern = str(a.pattern) ?? str(a.query) ?? str(a.regex);
  if (pattern) return { text: path ? `${pattern}  in ${path}` : pattern, path: false };
  if (path) return { text: path + lineRange(a), path: true };
  const url = str(a.url);
  if (url) return { text: url, path: false };
  const first = Object.values(a).map(str).find(Boolean);
  if (first) return { text: firstLine(first), path: false };
  const raw = JSON.stringify(args);
  return { text: raw === "{}" || raw === undefined ? "" : raw, path: false };
}

/**
 * The part of a shell command that differs between calls: agents prefix every command with
 * `cd <clone> &&` and sprinkle `2>&1`; the row drops both (the input keeps them).
 */
function shellCore(command: string) {
  return command
    .replace(/^\s*cd\s+\S+(\s+2>&1)?\s*&&\s*/, "")
    .replaceAll(/\s+2>&1/g, "")
    .trim();
}

/**
 * A tool's input as text: flat arguments as `key: value` lines, multi-line strings as they are;
 * anything nested as JSON.
 */
export function inputText(args: unknown): string {
  const a = asRecord(args);
  const values = Object.values(a);
  const flat =
    values.length > 0 && values.every((v) => ["string", "number", "boolean"].includes(typeof v));
  if (!flat) return JSON.stringify(args, null, 2);
  return Object.entries(a)
    .map(([k, v]) => (typeof v === "string" && v.includes("\n") ? `${k}:\n${v}` : `${k}: ${v}`))
    .join("\n");
}

/** `:120` or `:120-199` for a read with an offset (and a limit). */
function lineRange(a: Record<string, unknown>) {
  const offset = typeof a.offset === "number" ? a.offset : undefined;
  if (offset === undefined) return "";
  const limit = typeof a.limit === "number" ? a.limit : undefined;
  return limit ? `:${offset}-${offset + limit - 1}` : `:${offset}`;
}

function firstLine(text: string) {
  const [line, ...rest] = text.trim().split("\n");
  return rest.length ? `${line} …` : line;
}
