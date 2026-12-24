// Builds and verifies the Tessera Job 3 delivery. Trunk only: this file is not
// part of the overlay, so it never enters the delivered commit.
//
//   node tools/release.mjs ids                  print the commit and tree IDs
//   node tools/release.mjs build bundle|patch   write delivery/tessera-job3.<kind>
//   node tools/release.mjs verify bundle|patch|review|all
//   node tools/release.mjs selftest             round-trip both formats in scratch
//
// The commit is a pure function of the pinned base, overlay/ and the constants
// below. It is built in the index, so umask, line-ending settings, Git
// configuration and the clock cannot change it. Work happens in test/scratch/.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync,
  mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { base, download, overlay } from "./common.mjs";
import { runtime } from "./runtime.mjs";

const upstream = "https://github.com/khaed1/Tessera.git";
const branch = "tessera-job3";
const ref = "refs/heads/" + branch;
const identity = { name: "IdentityMD contributor", email: "contributor@identitymd.invalid" };
const date = "2026-12-24T18:00:00+0000";
const message = `feat: add persistence, authorization and operation history (Job 3)

Add a storage port with in-memory and PostgreSQL adapters, durable
operations with replay and conflict detection, capability-scoped writes,
an append-only operation history, RFC 8785 canonical JSON, portable
export and import, and configurable resource limits. Vendor PGlite as the
embedded PostgreSQL-compatible engine for offline tests.

Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>
`;

const root = fileURLToPath(new URL("../", import.meta.url));
const scratch = join(root, "test/scratch");
const delivery = join(root, "delivery");
const kinds = ["bundle", "patch"];
const fileFor = kind => "tessera-job3." + kind;

// Inherited GIT_* and npm_* settings would make results depend on the caller.
const cleanEnv = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(GIT_|npm_|NODE_OPTIONS$|NODE_TEST_CONTEXT$)/i.test(key)));
const gitEnv = {
  ...cleanEnv, LC_ALL: "C", TZ: "UTC",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email, GIT_AUTHOR_DATE: date,
  GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email, GIT_COMMITTER_DATE: date,
};
const gitConfig = ["core.autocrlf=false", "core.attributesFile=/dev/null", "core.hooksPath=/dev/null",
  "core.excludesFile=/dev/null", "gc.auto=0", "maintenance.auto=false", "pack.threads=1",
  "advice.detachedHead=false"].flatMap(item => ["-c", item]);

function gitRun(cwd, args, input) {
  const result = spawnSync("git", [...gitConfig, ...args],
    { cwd, env: gitEnv, input, maxBuffer: 1024 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}
function gitBytes(cwd, args, input) {
  const { status, signal, stdout, stderr } = gitRun(cwd, args, input);
  if (status !== 0)
    throw new Error(`git ${args[0]} exited with ${status ?? signal}: ${(stderr + "\n" + stdout.subarray(0, 2000)).trim()}`);
  return stdout;
}
const git = (cwd, ...args) => gitBytes(cwd, args).toString().trim();

function init(dir) {
  mkdirSync(dir);
  git(dir, "init", "-q", "--object-format=sha1", "-b", branch);
  return dir;
}

function fetchBase(dir) {
  init(dir);
  git(dir, "fetch", "-q", "--no-tags", upstream, `${base}:refs/heads/base`);
  assert.equal(git(dir, "rev-parse", "refs/heads/base"), base, "unexpected base commit");
  return dir;
}

function overlayFiles(dir, prefix = "") {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const name = prefix + entry.name;
    if (entry.isDirectory()) return overlayFiles(dir, name + "/");
    if (!entry.isFile()) throw new Error("Overlay entry is not a regular file: " + name);
    return [name];
  });
}

const tarballs = new Map();
function tarball({ origin }) {
  if (!tarballs.has(origin)) tarballs.set(origin, download(origin));
  return tarballs.get(origin);
}

// Commits base + overlay + vendored tarballs in a new repository at `dir`.
function assemble(dir, baseRepo, source) {
  init(dir);
  git(dir, "fetch", "-q", "--no-tags", baseRepo, "refs/heads/base:refs/heads/base");
  git(dir, "read-tree", base);
  const add = (name, bytes, mode = "100644") => {
    const blob = gitBytes(dir, ["hash-object", "-w", "--no-filters", "--stdin"], bytes).toString().trim();
    gitBytes(dir, ["update-index", "-z", "--add", "--index-info"], `${mode} ${blob}\t${name}\0`);
  };
  const names = overlayFiles(source);
  for (const name of names) {
    const path = join(source, name);
    add(name, readFileSync(path), lstatSync(path).mode & 0o100 ? "100755" : "100644");
  }

  // Build output or installed packages left in the overlay must not ship.
  writeFileSync(join(dir, ".gitignore"), gitBytes(dir, ["cat-file", "blob", ":.gitignore"]));
  if (names.length) {
    const ignored = gitRun(dir, ["check-ignore", "--no-index", "-z", "--stdin"], names.join("\0") + "\0");
    if (ignored.status !== 1)
      throw new Error("Overlay holds ignored files: " + (ignored.stdout + ignored.stderr).replaceAll("\0", " "));
  }

  const vendor = "vendor/npm/";
  const present = new Set(git(dir, "ls-files", "-z", "--", vendor).split("\0")
    .filter(name => name.endsWith(".tgz")));
  const { packages } = JSON.parse(gitBytes(dir, ["cat-file", "blob", `:${vendor}manifest.json`]));
  for (const entry of packages) {
    const { file, integrity } = entry;
    if (basename(file) !== file || !file.endsWith(".tgz")) throw new Error("Invalid filename " + file);
    const name = vendor + file;
    const missing = !present.delete(name);
    const bytes = missing ? tarball(entry) : gitBytes(dir, ["cat-file", "blob", ":" + name]);
    if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== integrity)
      throw new Error("Integrity mismatch for " + file);
    if (missing) add(name, bytes);
  }
  if (present.size) throw new Error("Tarballs missing from the manifest: " + [...present].join(" "));

  const tree = git(dir, "write-tree");
  assert.notEqual(tree, git(dir, "rev-parse", base + "^{tree}"), "the overlay changes nothing");
  const commit = gitBytes(dir, ["commit-tree", tree, "-p", base, "-F", "-"], message).toString().trim();
  git(dir, "update-ref", ref, commit);
  return { dir, baseRepo, commit, tree };
}

function write(kind, release, path) {
  if (kind === "bundle") {
    // HEAD is included so that a plain `git clone <bundle>` checks out the branch.
    git(release.dir, "bundle", "create", "-q", path, "HEAD", ref);
  } else {
    writeFileSync(path, gitBytes(release.dir, ["format-patch", "-1", "--stdout", "--binary", "--full-index",
      "--no-renames", "--no-signature", "-N", "--diff-algorithm=myers", release.commit]));
  }
}

function checkCommit(dir, { commit, tree }) {
  assert.equal(git(dir, "rev-parse", "HEAD^{tree}"), tree, "tree differs from the rebuilt tree");
  assert.equal(git(dir, "rev-list", "--parents", "-1", "HEAD"), `${commit} ${base}`,
    "commit or parent differs from the rebuilt commit");
  assert.equal(git(dir, "status", "--porcelain", "--untracked-files=all"), "", "restored checkout is not clean");
}

// Each verifier restores `path` into the new directory `dir` and leaves it checked out.
const verifiers = {
  bundle(path, release, dir) {
    init(dir);
    git(dir, "bundle", "verify", "-q", path);
    const heads = git(dir, "bundle", "list-heads", path).split("\n").sort();
    assert.deepEqual(heads, [`${release.commit} HEAD`, `${release.commit} ${ref}`], "unexpected bundle refs");
    git(dir, "fetch", "-q", "--no-tags", "--update-head-ok", path, `${ref}:${ref}`);
    assert.equal(git(dir, "rev-parse", "--is-shallow-repository"), "false", "history is shallow");
    assert.equal(git(dir, "fsck", "--full", "--unreachable", "--no-reflogs", "--no-progress"), "",
      "fsck reported extra objects");
    git(dir, "reset", "-q", "--hard");
    checkCommit(dir, release);
  },
  patch(path, release, dir) {
    init(dir);
    git(dir, "fetch", "-q", "--no-tags", release.baseRepo, "refs/heads/base:refs/heads/base");
    git(dir, "checkout", "-q", "--detach", base);
    git(dir, "am", "-q", "--keep-cr", "--committer-date-is-author-date", path);
    checkCommit(dir, release);
  },
};

function read(dir, name) {
  const path = join(dir, name);
  if (!existsSync(path)) throw new Error("Missing " + path);
  if (!lstatSync(path).isFile()) throw new Error("Not a regular file: " + path);
  return readFileSync(path);
}

function verifyReview(dir, { commit, tree }) {
  const text = read(dir, "REVIEW.md").toString();
  for (const [label, id] of Object.entries({ commit, tree }))
    if (!new RegExp(`\\b${id}\\b`).test(text)) throw new Error(`REVIEW.md does not name the ${label} ID ${id}`);
  const prose = text.replace(/^(```|~~~)[^]*?^\1/gm, "");
  const headings = [...prose.matchAll(/^## (\d+)(?!\.?\d)/gm)].map(match => match[1]);
  assert.deepEqual(headings, ["1", "2", "3", "4", "5", "6", "7"],
    "REVIEW.md needs the headings ## 1 to ## 7, once each and in order");
  const counts = new Set([...prose.matchAll(/\bOpen blockers = (\d+)\b/g)].map(match => match[1]));
  if (counts.size !== 1) throw new Error("REVIEW.md needs one 'Open blockers = N' value, with N a number");
  return Number([...counts][0]);
}

function verifySums(dir) {
  const listed = new Set();
  for (const line of read(dir, "SHA256SUMS").toString().replace(/\n$/, "").split("\n")) {
    const [, digest, name] = /^([0-9a-f]{64}) [ *](.+)$/.exec(line) ?? [];
    if (!name || basename(name) !== name)
      throw new Error(`SHA256SUMS needs sha256sum lines with names relative to delivery/, got: ${line}`);
    if (listed.has(name)) throw new Error("SHA256SUMS lists a file twice: " + name);
    if (createHash("sha256").update(read(dir, name)).digest("hex") !== digest)
      throw new Error("SHA-256 mismatch for " + name);
    listed.add(name);
  }
  const wanted = [...kinds.map(fileFor), "REPORT.md", "REVIEW.md"];
  const actual = readdirSync(dir).filter(name => name !== "SHA256SUMS");
  const unlisted = [...new Set([...wanted, ...actual])].filter(name => !listed.has(name));
  if (unlisted.length) throw new Error("SHA256SUMS does not list " + unlisted.join(", "));
}

function strictCheck(dir) {
  const tools = join(scratch, "runtime");
  const bin = runtime(tools);
  const result = spawnSync("npm", ["run", "check"], {
    cwd: dir, stdio: "inherit",
    env: { ...cleanEnv, PATH: bin + delimiter + process.env.PATH,
      npm_config_cache: join(tools, "cache"), TESSERA_STRICT_RUNTIME: "1" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`strict check exited with ${result.status ?? result.signal}`);
  assert.equal(git(dir, "status", "--porcelain", "--untracked-files=all"), "", "the strict check changed the checkout");
  const tap = readFileSync(join(dir, ".npm-check-cache/test-results.tap"), "utf8");
  return [...tap.matchAll(/^# ((?:tests|pass|fail|skipped|todo) \d+)$/gm)].map(match => match[1]).join(", ");
}

function selftest(work, baseRepo) {
  const ok = text => console.log("ok - " + text);
  const real = assemble(join(work, "real"), baseRepo, overlay);
  const again = assemble(join(work, "again"), baseRepo, overlay);
  assert.deepEqual([again.commit, again.tree], [real.commit, real.tree]);
  ok("two assemblies give one commit " + real.commit);

  // The current overlay plus content that mail and checkout filters tend to damage.
  const hard = join(work, "hard-overlay");
  cpSync(overlay, hard, { recursive: true });
  mkdirSync(join(hard, "edge"));
  writeFileSync(join(hard, "edge/crlf.txt"), "one\r\ntwo\r\n");
  writeFileSync(join(hard, "edge/no-newline.txt"), "From nobody Mon Sep 17 00:00:00 2001\n---\n-- \ntrailing \t");
  writeFileSync(join(hard, "edge/empty"), "");
  writeFileSync(join(hard, "edge/bytes.bin"), Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7) & 255)));
  writeFileSync(join(hard, "edge/latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  writeFileSync(join(hard, "edge/sp\u00e4ce \u6f22.txt"), "unicode \u{1f5c3}\n");
  writeFileSync(join(hard, "edge/run.sh"), "#!/bin/sh\n");
  chmodSync(join(hard, "edge/run.sh"), 0o755);
  const edge = assemble(join(work, "edge"), baseRepo, hard);
  assert.match(git(edge.dir, "ls-tree", ref, "edge/run.sh"), /^100755 /);

  const files = {};
  for (const [label, release] of Object.entries({ real, edge })) {
    for (const kind of kinds) {
      const path = files[`${label}-${kind}`] = join(work, `${label}.${kind}`);
      write(kind, release, path);
      verifiers[kind](path, release, join(work, `${label}-${kind}`));
      ok(`${label} ${kind} round-trips (${readFileSync(path).length} bytes)`);
    }
  }
  const clone = join(work, "clone");
  git(work, "clone", "-q", files["real-bundle"], clone);
  assert.equal(git(clone, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"), `${real.commit}\n${branch}`);
  ok("a plain clone of the bundle checks out " + branch);

  // Every verifier must also reject what it exists to catch.
  let count = 0;
  const rejects = (label, pattern, run) => {
    assert.throws(run, pattern, label);
    ok("rejects " + label);
  };
  const restore = (kind, path, release = real) => () => verifiers[kind](path, release, join(work, "bad-" + count++));
  rejects("a bundle of another tree", /unexpected bundle refs/, restore("bundle", files["edge-bundle"]));
  rejects("a patch of another tree", /tree differs/, restore("patch", files["edge-patch"]));

  const damaged = join(work, "damaged.bundle");
  const bytes = readFileSync(files["real-bundle"]);
  bytes[bytes.length >> 1] ^= 1;
  writeFileSync(damaged, bytes);
  rejects("a damaged bundle", /git fetch exited/, restore("bundle", damaged));

  const thin = join(work, "thin.bundle");
  git(real.dir, "bundle", "create", "-q", thin, "HEAD", ref, "^" + base);
  rejects("a bundle without full history", /git bundle exited/, restore("bundle", thin));

  const redated = join(work, "redated.patch");
  const patch = readFileSync(files["real-patch"], "utf8");
  writeFileSync(redated, patch.replace(/^Date: .*$/m, "Date: Fri, 25 Dec 2026 00:00:00 +0000"));
  rejects("a patch with other metadata", /commit or parent differs/, restore("patch", redated));

  const variant = (label, pattern, change) => {
    const dir = join(work, "overlay-" + count++);
    cpSync(overlay, dir, { recursive: true });
    change(dir);
    rejects(label, pattern, () => assemble(join(work, "bad-" + count++), baseRepo, dir));
  };
  variant("ignored files in the overlay", /ignored files: dist\/x\.js/, dir => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/x.js"), "");
  });
  variant("a symbolic link in the overlay", /not a regular file: link/, dir => symlinkSync("package.json", join(dir, "link")));
  variant("a tarball that fails its integrity check", /Integrity mismatch for ajv-8\.20\.0\.tgz/, dir => {
    mkdirSync(join(dir, "vendor/npm"), { recursive: true });
    writeFileSync(join(dir, "vendor/npm/ajv-8.20.0.tgz"), "x");
  });
  variant("a tarball the manifest omits", /missing from the manifest: vendor\/npm\/extra\.tgz/, dir => {
    mkdirSync(join(dir, "vendor/npm"), { recursive: true });
    writeFileSync(join(dir, "vendor/npm/extra.tgz"), "x");
  });

  const sample = join(work, "delivery");
  mkdirSync(sample);
  const review = join(sample, "REVIEW.md");
  const good = `# Review\n\nCommit ${real.commit}, tree \`${real.tree}\`.\n\n`
    + [1, 2, 3, 4, 5, 6, 7].map(n => `## ${n}. Item\n\nText.\n\n`).join("") + "Open blockers = 2\n";
  writeFileSync(review, good);
  assert.equal(verifyReview(sample, real), 2);
  ok("a complete review passes");
  for (const [label, pattern, text] of [
    ["a review without the commit ID", /commit ID/, good.replace(real.commit, real.commit.slice(0, 12))],
    ["a review without the tree ID", /tree ID/, good.replace(real.tree, "")],
    ["a review without heading 4", /## 1 to ## 7/, good.replace("## 4", "### 4")],
    ["a review with an unfilled blocker count", /Open blockers/, good.replace("= 2", "= N")],
  ]) {
    writeFileSync(review, text);
    rejects(label, pattern, () => verifyReview(sample, real));
  }
  writeFileSync(review, good);

  for (const kind of kinds) copyFileSync(files["real-" + kind], join(sample, fileFor(kind)));
  writeFileSync(join(sample, "REPORT.md"), "report\n");
  const line = name => createHash("sha256").update(readFileSync(join(sample, name))).digest("hex") + `  ${name}\n`;
  const sums = [...kinds.map(fileFor), "REPORT.md", "REVIEW.md"].map(line);
  writeFileSync(join(sample, "SHA256SUMS"), sums.join(""));
  verifySums(sample);
  ok("complete SHA256SUMS pass");
  writeFileSync(join(sample, "SHA256SUMS"), sums.slice(1).join(""));
  rejects("SHA256SUMS without the bundle", /does not list tessera-job3\.bundle/, () => verifySums(sample));
  writeFileSync(join(sample, "SHA256SUMS"), sums.join(""));
  appendFileSync(join(sample, "REPORT.md"), "edited\n");
  rejects("a file changed after hashing", /mismatch for REPORT\.md/, () => verifySums(sample));
  console.log("selftest passed");
}

function main([command, target, ...rest]) {
  const targets = { ids: [undefined], build: kinds, verify: [...kinds, "review", "all"], selftest: [undefined] };
  if (!Object.hasOwn(targets, command ?? "") || !targets[command].includes(target) || rest.length) {
    console.error("Usage: node tools/release.mjs ids | build bundle|patch | verify bundle|patch|review|all | selftest");
    return 2;
  }
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, "release-"));
  try {
    const baseRepo = fetchBase(join(work, "base"));
    if (command === "selftest") {
      selftest(work, baseRepo);
      return 0;
    }
    const release = assemble(join(work, "release"), baseRepo, overlay);
    if (command === "ids") {
      console.log(`commit ${release.commit}\ntree ${release.tree}`);
      return 0;
    }
    if (command === "build") {
      const path = join(work, fileFor(target));
      write(target, release, path);
      verifiers[target](path, release, join(work, "restored"));
      mkdirSync(delivery, { recursive: true });
      renameSync(path, join(delivery, fileFor(target)));
      console.log(`wrote delivery/${fileFor(target)}\ncommit ${release.commit}\ntree ${release.tree}`);
      return 0;
    }
    const all = target === "all";
    if (all) {
      verifySums(delivery);
      console.log("ok - SHA256SUMS");
    }
    if (all || target === "review")
      console.log(`ok - REVIEW.md, open blockers = ${verifyReview(delivery, release)}`);
    for (const kind of kinds.filter(kind => all || kind === target)) {
      read(delivery, fileFor(kind));
      verifiers[kind](join(delivery, fileFor(kind)), release, join(work, kind));
      console.log("ok - " + fileFor(kind));
    }
    if (all) console.log("ok - strict check on the tree restored from the bundle: " + strictCheck(join(work, "bundle")));
    console.log(`verified ${target}\ncommit ${release.commit}\ntree ${release.tree}`);
    return 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  console.error("release: " + error.message);
  process.exitCode = 1;
}
