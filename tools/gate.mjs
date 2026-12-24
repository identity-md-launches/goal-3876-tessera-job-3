#!/usr/bin/env node
// Target gate for the overlay (trunk-only; never copied into Tessera).
//
//   node tools/gate.mjs <file> [file...]
//
// 1. Every named path (relative to this repository's root) must exist, be a
//    regular file and be nonempty; otherwise exit 1 before any network or build work.
// 2. Assemble Tessera at the pinned base with the overlay into a fresh scratch
//    directory and run the strict offline check:
//      node tools/assemble.mjs <fresh dir> --check
//    The exit status of that command is this command's exit status.
//
// Downloads (clone, tarballs, Node/npm) are attempted up to three times. Once the
// check itself has started nothing is retried, so a failing test always fails the gate.
// The console shows progress, the summary and every failure with machine paths
// replaced by <repo>, <gate>, <tmp> and <home>. The complete output is kept, on failure,
// next to the kept checkout.
//
// Environment:
//   TESSERA_GATE_DIR   parent of the fresh directory (default: test/scratch/gate).
//                      The Node/npm runtime is cached in its runtime/ and reused.
//   TESSERA_GATE_KEEP  "1" also keeps the checkout and log of a passing run.
//   TESSERA_GATE_TESTS space-separated checkout-relative suites to limit the
//                      check to, for local iteration (default: every suite).
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ATTEMPTS = 3;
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
  if (isAbsolute(file) || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    problems.push(`${file}: must be a path inside the repository`);
    continue;
  }
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) problems.push(`${file}: missing`);
  else if (!stat.isFile()) problems.push(`${file}: not a regular file`);
  else if (stat.size === 0) problems.push(`${file}: empty`);
}
if (problems.length > 0) {
  for (const problem of problems) process.stderr.write(`[gate] FAILED: ${problem}\n`);
  process.exit(1);
}
process.stdout.write(`[gate] ${files.length} named file(s) present and nonempty\n`);

const parent = resolve(root, process.env.TESSERA_GATE_DIR || "test/scratch/gate");
mkdirSync(parent, { recursive: true });
const tests = (process.env.TESSERA_GATE_TESTS || "").split(/\s+/).filter(Boolean);

// The outcome must not depend on how the caller was started: an inherited
// NODE_TEST_CONTEXT makes a nested `node --test` run nothing, GIT_DIR redirects the
// clone, and NODE_OPTIONS changes every child. The suites write over 270 MiB of
// temporary files, so those go beside the checkout, not to a possibly small /tmp.
const temp = mkdtempSync(join(parent, "tmp-"));
const env = { ...process.env, TMPDIR: temp, TMP: temp, TEMP: temp, GIT_TERMINAL_PROMPT: "0" };
for (const name of ["NODE_OPTIONS", "NODE_TEST_CONTEXT", "NODE_V8_COVERAGE", "NODE_PATH", "FORCE_COLOR", "NO_COLOR",
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"]) delete env[name];

// Longest first: the repository or temporary directory may lie inside the home directory.
const places = [[root, "<repo>"], [parent, "<gate>"], [temp, "<tmp>"], [tmpdir(), "<tmp>"], [homedir(), "<home>"]]
  .filter(([path]) => path.length > 1).sort((a, b) => b[0].length - a[0].length);
const clean = (line) => places.reduce((text, [path, name]) => text.replaceAll(path, name), line);

/** One assemble --check into a fresh directory. */
function attempt() {
  // git clone accepts an existing empty directory, so the mkdtemp directory is the
  // checkout itself and the ../runtime cache of assemble.mjs is `parent`/runtime.
  const work = mkdtempSync(join(parent, "run-"));
  const log = work + ".log";
  process.stdout.write(`[gate] node tools/assemble.mjs ${clean(work)} --check${tests.map((t) => " " + t).join("")}\n`);
  return new Promise((done) => {
    const out = createWriteStream(log);
    const recent = [];
    const failures = [];
    let checking = false;
    let failing = false;
    const child = spawn(process.execPath, [join(root, "tools/assemble.mjs"), work, "--check", ...tests],
      { cwd: root, stdio: ["ignore", "pipe", "pipe"], env });
    const read = (raw) => {
      const line = clean(raw);
      out.write(line + "\n");
      if (line.trim()) recent.push(line);
      if (recent.length > 40) recent.shift();
      if (line.startsWith("[check]")) checking = true;
      if (/^\[check\]|^ℹ (tests|pass|fail|skipped) /.test(line)) process.stdout.write(line.slice(0, 160) + "\n");
      // The spec reporter ends with every failure in full, compiler errors come as they occur.
      if (/^✖ failing tests:/.test(line)) failing = true;
      if (failing || /error TS\d+|^npm error|^(fatal|curl|tar|Error): |\[check\] FAILED/.test(line)) failures.push(line);
    };
    let error;
    child.on("error", (e) => { error = e; });
    const readers = [child.stdout, child.stderr].map((stream) => {
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      lines.on("line", read);
      return new Promise((closed) => lines.on("close", closed));
    });
    child.on("close", async (code, signal) => {
      await Promise.all(readers);
      await new Promise((ended) => out.end(ended));
      done({ work, log, checking, status: code ?? 1, reason: error ? clean(error.message) : signal ?? `exit ${code}`,
        report: failures.length > 0 ? failures : recent });
    });
  });
}

let run;
for (let n = 1; n <= ATTEMPTS; n++) {
  run = await attempt();
  if (run.status === 0 || run.checking || n === ATTEMPTS) break;
  process.stderr.write(`[gate] assembly stopped before the check (${run.reason}), attempt ${n} of ${ATTEMPTS}:\n`);
  process.stderr.write(run.report.slice(-8).map((line) => "  " + line.slice(0, 300) + "\n").join(""));
  rmSync(run.work, { recursive: true, force: true });
  rmSync(run.log, { force: true });
  await new Promise((wake) => setTimeout(wake, n * 2000));
}
rmSync(temp, { recursive: true, force: true });

if (run.status === 0) {
  if (process.env.TESSERA_GATE_KEEP !== "1") {
    rmSync(run.work, { recursive: true, force: true });
    rmSync(run.log, { force: true });
  }
} else {
  process.stderr.write(run.report.slice(0, 200).map((line) => line.slice(0, 500) + "\n").join(""));
  // Last, so that a truncated tail still names what failed.
  const names = [...new Set(run.report.filter((line) => /^\s*✖ (?!failing tests)|error TS\d+|^(fatal|curl|tar|Error): /.test(line)).map((line) => line.trim()))];
  for (const name of names.slice(0, 10)) process.stderr.write(`[gate] ${name.slice(0, 160)}\n`);
  process.stderr.write(`[gate] FAILED ${run.checking ? "in the check" : "before the check (clone, download or runtime)"}: `
    + `assemble --check, ${run.reason}; checkout and .log kept at ${clean(run.work)}\n`);
}
process.stdout.write(`[gate] exit ${run.status}\n`);
process.exitCode = run.status;
