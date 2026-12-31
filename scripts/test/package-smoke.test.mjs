import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectPackage } from "../lib/package-smoke-probe.mjs";

test("consumer probe rejects an outside resolution, wrong package, unpacked specifiers and missing types", async () => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "ipab-host-pack-test-")),
  );
  try {
    const root = join(dir, "consumer");
    const installed = join(root, "installed");
    const manifestPath = join(installed, "package.json");
    const name = "@ipab/host";
    const exports = {
      ".": { import: "./index.js", types: "./index.d.ts" },
      "./package.json": "./package.json",
    };
    const manifest = { name, exports, private: false };
    await mkdir(installed, { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest));
    const verify = (parent = root, expectedName = name) =>
      inspectPackage(parent, expectedName, manifestPath, Object.keys(exports));
    await assert.rejects(verify(join(root, "other")), /outside the consumer/);
    await assert.rejects(
      verify(root, "@ipab/host-client"),
      /Wrong package installed/,
    );
    await writeFile(
      manifestPath,
      JSON.stringify({
        ...manifest,
        dependencies: { "@ipab/kernel": "catalog:" },
      }),
    );
    await assert.rejects(verify(), /catalog:/);
    await writeFile(manifestPath, JSON.stringify(manifest));
    await writeFile(join(installed, "index.js"), "export {};");
    await assert.rejects(verify(), { code: "ENOENT" });
    await writeFile(join(installed, "index.d.ts"), "export {};");
    assert.equal((await verify()).manifest.name, name);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
