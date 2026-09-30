import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildSite, releaseFiles } from "../scripts/build_site.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

async function listFiles(directory, prefix = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const relative = join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(join(directory, entry.name), relative));
    else files.push(relative);
  }
  return files;
}

test("公開物には動作に必要な資産だけを含める", async () => {
  const output = await buildSite();
  const files = await listFiles(output);
  assert.ok(files.includes("index.html"));
  assert.ok(files.includes("service-worker.js"));
  assert.ok(!files.some((file) => file.startsWith("public/data/")));
  assert.ok(files.includes("_headers"));
  assert.ok(files.every((file) =>
    ["index.html", "manifest.webmanifest", "service-worker.js", "_headers"].includes(file)
    || file.startsWith("src/") || file.startsWith("public/icons/")
  ));
  assert.ok(!files.some((file) => file.startsWith("docs/") || file.startsWith("tests/") || file.startsWith("scripts/")
    || file.startsWith("node_modules/") || file.startsWith(".git/") || file.includes(".env")));

  const worker = await readFile(join(output, "service-worker.js"), "utf8");
  const sourceHash = createHash("sha256");
  for (const path of releaseFiles) {
    sourceHash.update(path).update("\0").update(await readFile(join(root, path)));
  }
  assert.match(worker, new RegExp(`const CACHE_NAME = "haiku-leaner-shell-${sourceHash.digest("hex").slice(0, 16)}";`));
  const shellMatch = worker.match(/const SHELL_FILES = \[([\s\S]*?)\];/);
  assert.ok(shellMatch);
  const shellPaths = [...shellMatch[1].matchAll(/"(\.\/[^\"]+)"/g)].map((match) => match[1]);
  for (const path of shellPaths) {
    if (path === "./") continue;
    assert.ok(files.includes(path.slice(2)), `${path} が公開物にありません`);
  }
  const headers = await readFile(join(output, "_headers"), "utf8");
  assert.match(headers, /Content-Security-Policy:/);
  assert.match(headers, /connect-src 'self'/);
});
