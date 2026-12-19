// Renders a file/folder path on a single line: dimmed directory prefix
// (leading-ellipsized when long) + prominent basename + optional muted line.
// Full path always lives in the `title` tooltip.

interface PathTextProps {
  path: string;
  line?: number | null;
  endLine?: number | null;
  /** Character budget for the directory prefix before it's shortened with a leading `…/` (default 24). 0 hides the dir. */
  maxDirChars?: number;
  className?: string;
  title?: string;
}

function splitPath(raw: string): { dir: string; base: string } {
  const clean = raw.replace(/\\/g, "/");
  const stripped = clean.replace(/\/+$/, "");
  if (!stripped) {
    return clean.startsWith("/") ? { dir: "", base: "/" } : { dir: "", base: clean };
  }
  const idx = stripped.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: stripped };
  const dir = idx === 0 ? "/" : `${stripped.slice(0, idx)}/`;
  return { dir, base: stripped.slice(idx + 1) };
}

function shortenLeadingDir(dir: string, maxChars: number): string {
  if (!dir || maxChars <= 0) return "";
  if (dir.length <= maxChars) return dir;
  const body = dir.endsWith("/") ? dir.slice(0, -1) : dir;
  const parts = body.split("/").filter(Boolean);
  const budget = Math.max(3, maxChars - 2); // room for the leading "…/"
  let out = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const candidate = out ? `${parts[i]}/${out}` : `${parts[i]}/`;
    if (candidate.length > budget) break;
    out = candidate;
  }
  if (!out) {
    const last = parts[parts.length - 1] ?? "";
    if (!last) return "…/";
    const keep = Math.max(1, budget - 1);
    out = `${last.slice(-keep)}/`;
  }
  return `…/${out}`;
}

export function PathText({
  path,
  line = null,
  endLine = null,
  maxDirChars = 24,
  className,
  title,
}: PathTextProps) {
  if (!path) return null;
  const clean = path.replace(/\\/g, "/");
  const { dir, base } = splitPath(clean);
  const shortDir = shortenLeadingDir(dir, maxDirChars);
  const hasLine = typeof line === "number" && Number.isFinite(line) && line > 0;
  const hasEnd =
    hasLine &&
    typeof endLine === "number" &&
    Number.isFinite(endLine) &&
    endLine > (line as number);
  const lineText = hasLine ? (hasEnd ? `${line}–${endLine}` : `${line}`) : null;
  const full = lineText ? `${clean}:${lineText}` : clean;

  return (
    <span className={`path-text${className ? ` ${className}` : ""}`} title={title ?? full}>
      {shortDir ? <span className="path-text-dir">{shortDir}</span> : null}
      <span className="path-text-base">{base}</span>
      {lineText ? <span className="path-text-line">:{lineText}</span> : null}
    </span>
  );
}

/** Convenience: full-path title string with optional line / range. */
export function pathTitle(
  path: string,
  line?: number | null,
  endLine?: number | null,
): string {
  const clean = (path ?? "").replace(/\\/g, "/");
  if (typeof line === "number" && Number.isFinite(line) && line > 0) {
    if (typeof endLine === "number" && Number.isFinite(endLine) && endLine > line) {
      return `${clean}:${line}–${endLine}`;
    }
    return `${clean}:${line}`;
  }
  return clean;
}
