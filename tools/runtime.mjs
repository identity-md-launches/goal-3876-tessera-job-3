import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { download } from "./common.mjs";

const npmIntegrity = "SDd/hHg3KqHE5Ht2NHWxNYNtqCQ2pXAPLl6OtQhPyED5PHsRfrOtO199MZTIG2cQoQ1ZRI9t28shrD+2cr3AAw==";

export function runtime(root) {
  const musl = process.platform === "linux" && !process.report.getReport().header.glibcVersionRuntime;
  const build = `node-v24.21.0-${process.platform}-${process.arch}${musl ? "-musl" : ""}`;
  const target = join(root, build + "-npm-11.19.0");
  const bin = join(target, "bin");
  if (existsSync(target)) return bin;

  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "install-"));
  try {
    const dist = "https://nodejs.org/dist/v24.21.0/";
    const archive = build + ".tar.gz";
    const sums = download(dist + "SHASUMS256.txt").toString().split("\n");
    const expected = sums.find(line => line.endsWith("  " + archive))?.split(" ")[0];
    if (!expected) throw new Error("No Node distribution for " + build);
    const node = download(dist + archive);
    if (createHash("sha256").update(node).digest("hex") !== expected)
      throw new Error("Node checksum mismatch");
    const npm = download("https://registry.npmjs.org/npm/-/npm-11.19.0.tgz");
    if (createHash("sha512").update(npm).digest("base64") !== npmIntegrity)
      throw new Error("npm checksum mismatch");
    execFileSync("tar", ["--no-same-owner", "-xzf", "-", "-C", dir, "--strip-components=1", build + "/bin/node"], { input: node });
    execFileSync("tar", ["--no-same-owner", "-xzf", "-", "-C", dir], { input: npm });
    symlinkSync("../package/bin/npm-cli.js", join(dir, "bin/npm"));
    renameSync(dir, target);
  } finally {
    if (existsSync(dir)) rmSync(dir, { recursive: true });
  }
  return bin;
}
