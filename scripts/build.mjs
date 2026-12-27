/**
 * Compile the plugin and normalize relative import extensions in declaration
 * files. TypeScript rewrites `.ts` imports in emitted JavaScript because of
 * `rewriteRelativeImportExtensions`, but it leaves them in `.d.ts` output.
 * Consumers of the built package must see `.js` specifiers there as well.
 */

import { execFileSync } from "node:child_process"
import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const root = process.cwd()
const dist = path.join(root, "dist")

await rm(dist, { recursive: true, force: true })
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], {
  cwd: root,
  stdio: "inherit",
})

async function declarationFiles(directory) {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await declarationFiles(file)))
    else if (entry.isFile() && entry.name.endsWith(".d.ts")) files.push(file)
  }
  return files
}

for (const file of await declarationFiles(dist)) {
  const source = await readFile(file, "utf8")
  const rewritten = source.replace(/(\.{1,2}\/[^"']+)\.ts(?=["'])/g, "$1.js")
  if (rewritten !== source) await writeFile(file, rewritten)
}
