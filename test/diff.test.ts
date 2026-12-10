import assert from "node:assert/strict";
import test from "node:test";
import { parseUnifiedDiff } from "../src/diff.ts";

test("parseUnifiedDiff splits multi-file git patches and counts additions/deletions", () => {
  const sample = [
    "diff --git a/src/App.tsx b/src/App.tsx",
    "index 1111111..2222222 100644",
    "--- a/src/App.tsx",
    "+++ b/src/App.tsx",
    "@@ -10,3 +10,4 @@ export default function App() {",
    "   const ready = true;",
    "-  const mode = 'old';",
    "+  const mode = 'new';",
    "+  const cockpit = true;",
    "diff --git a/src/App.css b/src/App.css",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/App.css",
    "@@ -0,0 +1,2 @@",
    "+.shell { display: flex; }",
    "+.pane { flex: 1; }",
  ].join("\n");

  const files = parseUnifiedDiff(sample);
  assert.equal(files.length, 2);

  assert.equal(files[0].path, "src/App.tsx");
  assert.equal(files[0].added, 2);
  assert.equal(files[0].removed, 1);
  assert.ok(files[0].lines.some((l) => l.kind === "hunk" && l.text.startsWith("@@ -10,3")));

  assert.equal(files[1].path, "src/App.css");
  assert.equal(files[1].added, 2);
  assert.equal(files[1].removed, 0);
});

test("parseUnifiedDiff handles headerless unified hunks cleanly", () => {
  const sample = "@@ -1,2 +1,2 @@\n-old\n+new\n unchanged\n";
  const files = parseUnifiedDiff(sample);
  assert.equal(files.length, 1);
  assert.equal(files[0].path, "Patch");
  assert.equal(files[0].added, 1);
  assert.equal(files[0].removed, 1);
});
