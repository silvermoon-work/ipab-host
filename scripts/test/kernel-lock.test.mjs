import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";

const version = "0.4.0-rc.2";
const launcher = "@ipab/kernel";
const client = "@ipab/kernel-client";
const native = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64-gnu",
  "linux-x64-gnu",
  "win32-arm64-msvc",
  "win32-x64-msvc",
].map((suffix) => `${launcher}-${suffix}`);
const readYaml = (name) =>
  parseAllDocuments(
    readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"),
  ).map((doc) => {
    assert.deepEqual(doc.errors, []);
    return doc.toJS();
  });

test("the frozen workspace selects one kernel release including all native platforms", () => {
  const [{ catalog }] = readYaml("pnpm-workspace.yaml");
  const documents = readYaml("pnpm-lock.yaml");
  const lock = documents.find((doc) => doc.catalogs);
  assert.ok(lock, "Missing workspace dependency lock document");
  for (const name of [launcher, client]) {
    assert.equal(catalog[name], version, name);
    assert.deepEqual(lock.catalogs.default[name], {
      specifier: version,
      version,
    });
  }
  for (const [directory, importer] of Object.entries(lock.importers)) {
    for (const group of [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
    ]) {
      for (const name of [launcher, client]) {
        const entry = importer[group]?.[name];
        if (entry)
          assert.deepEqual(
            entry,
            { specifier: "catalog:", version },
            directory,
          );
      }
    }
  }
  const expected = [launcher, client, ...native]
    .map((name) => `${name}@${version}`)
    .sort();
  for (const section of documents
    .flatMap((doc) => [doc.packages, doc.snapshots])
    .filter(Boolean)) {
    const kernelKeys = Object.keys(section)
      .filter((key) => /^@ipab\/kernel(?:@|-)/.test(key))
      .sort();
    assert.deepEqual(
      kernelKeys,
      section === lock.packages || section === lock.snapshots ? expected : [],
    );
  }
  assert.deepEqual(
    lock.snapshots[`${launcher}@${version}`].optionalDependencies,
    Object.fromEntries(native.map((name) => [name, version])),
  );
});
