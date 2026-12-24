import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { base, overlay } from "./common.mjs";

const [source, ...paths] = process.argv.slice(2);
if (!source || !paths.length) throw new Error("Usage: node tools/collect.mjs <dir> <path>...");
const dir = resolve(source);
function files(...args) {
  const output = execFileSync("git", ["--literal-pathspecs", ...args, "-z", "--", ...paths],
    { cwd: dir, encoding: "utf8" });
  return output.split("\0").filter(Boolean);
}

const changed = files("diff", "--name-only", "--no-renames", "--diff-filter=d", base);
const added = files("ls-files", "--others", "--exclude-standard");
for (const name of [...new Set([...changed, ...added])].sort()) {
  if (name.startsWith("vendor/npm/") && name.endsWith(".tgz")) continue;
  const from = join(dir, name);
  if (!lstatSync(from).isFile()) throw new Error("Expected a regular file: " + name);
  const to = join(overlay, name);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  console.log(name);
}
