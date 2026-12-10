export type DiffLineKind = "hunk" | "add" | "del" | "meta" | "ctx";

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
};

export type DiffFile = {
  path: string;
  added: number;
  removed: number;
  lines: DiffLine[];
};

function cleanDiffPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("b/") || trimmed.startsWith("a/")) return trimmed.slice(2);
  return trimmed;
}

export function parseUnifiedDiff(patch: string): DiffFile[] {
  const normalized = patch.replace(/\r\n/g, "\n");
  if (!normalized.trim()) return [];

  const rawLines = normalized.split("\n");
  if (rawLines[rawLines.length - 1] === "") rawLines.pop();

  const files: DiffFile[] = [];
  let current: DiffFile | null = null;

  const ensureFile = (fallbackPath = "Patch"): DiffFile => {
    if (!current) {
      current = { path: fallbackPath, added: 0, removed: 0, lines: [] };
      files.push(current);
    }
    return current;
  };

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const nextPath = match ? match[2] : line.slice("diff --git ".length).trim();
      current = { path: nextPath || "Modified file", added: 0, removed: 0, lines: [] };
      files.push(current);
      continue;
    }

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target && target !== "/dev/null") {
        const file = ensureFile(cleanDiffPath(target));
        if (file.path === "Patch") file.path = cleanDiffPath(target);
      }
      ensureFile().lines.push({ kind: "meta", text: line });
      continue;
    }

    if (
      line.startsWith("--- ") ||
      line.startsWith("index ") ||
      line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") ||
      line.startsWith("similarity index ") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      const file = ensureFile();
      if (line.startsWith("--- ") && file.path === "Patch") {
        const src = line.slice(4).trim();
        if (src && src !== "/dev/null") file.path = cleanDiffPath(src);
      }
      file.lines.push({ kind: "meta", text: line });
      continue;
    }

    const file = ensureFile();
    if (line.startsWith("@@")) {
      file.lines.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) {
      file.added += 1;
      file.lines.push({ kind: "add", text: line });
    } else if (line.startsWith("-")) {
      file.removed += 1;
      file.lines.push({ kind: "del", text: line });
    } else {
      file.lines.push({ kind: "ctx", text: line });
    }
  }

  return files;
}
