import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const base = "f330093cca937d8226359698998638a7eddebdf9";
export const overlay = fileURLToPath(new URL("../overlay/", import.meta.url));

export function verify(dir) {
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  if (sha !== base) throw new Error(`Expected ${base}, got ${sha}`);
}

export function download(url) {
  return execFileSync("curl", ["-fsSL", "--proto", "=https", "--retry", "2", "--", url],
    { maxBuffer: 128 * 1024 * 1024 });
}
