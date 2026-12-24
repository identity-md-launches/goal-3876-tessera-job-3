# Tessera Job 3 overlay

Each file under `overlay/` replaces or adds the same relative path in Tessera
at `f330093cca937d8226359698998638a7eddebdf9`. Keep the checkout and downloaded
tarballs outside the overlay. The tools use Node.js built-ins, Git, curl and
tar on Unix-like systems.

## Assemble and check

```sh
node tools/assemble.mjs test/scratch/work --check
```

Choose a fresh destination. Assembly clones Tessera, verifies the pinned
commit, copies the overlay and verifies the manifest's SHA-512 digests,
downloading missing tarballs from their registry origins. Omit `--check`
to stop there. With it, the tool downloads and reuses Node 24.21.0 and
npm 11.19.0 in a sibling `runtime/` directory and runs the strict offline
check. Append checkout-relative suite paths after `--check` to limit tests,
for example `test/persistence-engine.test.mjs`.

## Collect edits

```sh
node tools/collect.mjs test/scratch/work package.json package-lock.json vendor/npm test
```

Paths are relative to the assembled checkout. The command copies and lists
changed files and new non-ignored files under those paths. It skips vendored
tarballs. Deletions are not represented. Review the overlay before committing.
