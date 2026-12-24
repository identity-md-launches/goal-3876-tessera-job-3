import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, delimiter, join, resolve } from "node:path";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { base, download, overlay, verify } from "./common.mjs";
import { runtime } from "./runtime.mjs";

const [destination, check, ...tests] = process.argv.slice(2);
if (!destination || (check !== undefined && check !== "--check"))
  throw new Error("Usage: node tools/assemble.mjs <dir> [--check [test files...]]");
const dir = resolve(destination);
execFileSync("git", ["clone", "--no-checkout", "https://github.com/khaed1/Tessera.git", dir], { stdio: "inherit" });
execFileSync("git", ["checkout", "--detach", base], { cwd: dir, stdio: "inherit" });
verify(dir);
cpSync(overlay, dir, { recursive: true });

const vendor = join(dir, "vendor/npm");
const manifest = JSON.parse(readFileSync(join(vendor, "manifest.json"), "utf8"));
for (const { file, origin, integrity } of manifest.packages) {
  if (basename(file) !== file || !file.endsWith(".tgz")) throw new Error("Invalid filename " + file);
  const path = join(vendor, file);
  const present = existsSync(path);
  const bytes = present ? readFileSync(path) : download(origin);
  if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== integrity)
    throw new Error("Integrity mismatch for " + file);
  if (!present) writeFileSync(path, bytes, { flag: "wx" });
}

if (check) {
  const root = resolve(dir, "../runtime");
  const bin = runtime(root);
  const result = spawnSync("npm", ["run", "check", "--", ...tests], {
    cwd: dir, stdio: "inherit",
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH,
      npm_config_cache: join(root, "cache"), TESSERA_STRICT_RUNTIME: "1" },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
