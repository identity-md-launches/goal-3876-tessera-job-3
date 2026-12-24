#!/usr/bin/env node
// Target gate for the overlay (trunk-only; never copied into Tessera).
//
//   node tools/gate.mjs <file> [file...]
//
// 1. Every named path (relative to this repository's root) must exist, be a
//    regular file and be nonempty. A missing or empty file fails before any
//    network or build work.
// 2. Assemble Tessera at the pinned base with the overlay into a fresh scratch
//    directory and run the strict offline check:
//      node tools/assemble.mjs <fresh dir> --check
//    The exit status of that command is this command's exit status.
//
// Environment:
//   TESSERA_GATE_DIR   parent of the fresh directory (default: test/scratch/gate)
//                      The Node/npm runtime is cached in its sibling runtime/ dir
//                      by tools/assemble.mjs and reused across runs.
//   TESSERA_GATE_KEEP  "1" keeps the assembled checkout after a passing run
//                      (a failing run always keeps it for inspection).
//   TESSERA_GATE_TESTS space-separated checkout-relative suites to limit the
//                      check to (default: every suite).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const files = process.argv.slice(2);
if (files.length === 0) {
  process.stderr.write("Usage: node tools/gate.mjs <file> [file...]\n");
  process.exit(2);
}

const problems = [];
for (const file of files) {
  const path = resolve(root, file);
  const rel = relative(root, path);
  if (isAbsolute(file) || rel.startsWith("..") || isAbsolute(rel)) {
    problems.push(`${file}: must be a path inside the repository`);
    continue;
  }
  let stat;
  try {
    stat = statSync(path);
  } catch {
    problems.push(`${file}: missing`);
    continue;
  }
  if (!stat.isFile()) problems.push(`${file}: not a regular file`);
  else if (stat.size === 0) problems.push(`${file}: empty`);
}
if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`[gate] FAILED: ${problem}\n`);
  process.exit(1);
}
process.stdout.write(`[gate] ${files.length} named file(s) present and nonempty\n`);

const parent = resolve(root, process.env.TESSERA_GATE_DIR || "test/scratch/gate");
mkdirSync(parent, { recursive: true });
// git clone accepts an existing empty directory, so the fresh mkdtemp directory
// is the checkout itself and assemble.mjs's ../runtime cache is `parent`/runtime.
const work = mkdtempSync(join(parent, "run-"));
const tests = (process.env.TESSERA_GATE_TESTS || "").split(/\s+/).filter(Boolean);
process.stdout.write(`[gate] node tools/assemble.mjs ${relative(root, work)} --check${tests.map((t) => " " + t).join("")}\n`);

const result = spawnSync(process.execPath, [join(root, "tools/assemble.mjs"), work, "--check", ...tests], {
  cwd: root,
  stdio: "inherit",
  env: process.env,
});
if (result.error) {
  process.stderr.write(`[gate] FAILED: ${result.error.message}\n`);
  process.exit(1);
}
const status = result.status ?? 1;
if (status === 0 && process.env.TESSERA_GATE_KEEP !== "1") {
  rmSync(work, { recursive: true, force: true });
} else if (status !== 0) {
  process.stderr.write(`[gate] FAILED: assemble --check exited ${result.signal ?? status}; checkout kept at ${relative(root, work)}\n`);
}
process.stdout.write(`[gate] exit ${status}\n`);
process.exit(status);
