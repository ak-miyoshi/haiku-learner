"use strict";

import { copyFile, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "dist");

// Only these files are published. In particular, scripts, tests and local
// configuration files must never be copied into the Pages output directory.
export const releaseFiles = [
  "_headers",
  "index.html",
  "manifest.webmanifest",
  "service-worker.js",
  "src/app.js",
  "src/assets.js",
  "src/inference.js",
  "src/user-dataset.js",
  "src/phrase-input.js",
  "src/db.js",
  "src/generator.js",
  "src/preference-model.js",
  "src/styles.css",
  "public/icons/icon-192.png",
  "public/icons/icon-512.png",
  "public/icons/apple-touch-icon.png",
  "public/icons/haiku.svg",
];

export async function buildSite() {
  const hash = createHash("sha256");
  for (const relativePath of releaseFiles) {
    const source = join(root, relativePath);
    const stat = await lstat(source);
    if (!stat.isFile()) throw new Error(`公開用ファイルが通常のファイルではありません: ${relativePath}`);
    hash.update(relativePath).update("\0").update(await readFile(source));
  }
  const cacheName = `haiku-leaner-shell-${hash.digest("hex").slice(0, 16)}`;
  await rm(output, { recursive: true, force: true });
  for (const relativePath of releaseFiles) {
    const destination = join(output, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    if (relativePath === "service-worker.js") {
      const source = await readFile(join(root, relativePath), "utf8");
      const pattern = /^const CACHE_NAME = "haiku-leaner-[^"]+";$/gm;
      const matches = source.match(pattern);
      if (matches?.length !== 1) throw new Error("Service Workerのキャッシュ名を更新できません");
      await writeFile(destination, source.replace(pattern, `const CACHE_NAME = "${cacheName}";`));
    } else {
      await copyFile(join(root, relativePath), destination);
    }
  }
  const topLevel = await readdir(output);
  if (topLevel.some((name) => !["_headers", "index.html", "manifest.webmanifest", "service-worker.js", "src", "public"].includes(name))) {
    throw new Error("公開ディレクトリに想定外のファイルがあります");
  }
  const publishedData = await readdir(join(output, "public", "data")).catch(() => []);
  if (publishedData.length) throw new Error("公開物に利用者データが含まれています");
  return output;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const built = await buildSite();
  process.stdout.write(`公開用ファイル ${releaseFiles.length} 件を ${built} に配置しました\n`);
}
