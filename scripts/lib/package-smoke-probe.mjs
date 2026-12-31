import assert from "node:assert/strict";
import { access, readFile, realpath } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const client = "@ipab/host-client";
const host = "@ipab/host";
const hostExports = [
  ".",
  "./gateway",
  "./gateway-client",
  "./gateway-identity",
  "./managed-service",
  "./package.json",
];

function inside(parent, child) {
  const path = relative(parent, child);
  return (
    path !== "" &&
    path !== ".." &&
    !path.startsWith(`..${sep}`) &&
    !isAbsolute(path)
  );
}

export async function inspectPackage(root, name, entry, exports) {
  const manifestPath = await realpath(entry);
  assert.ok(
    inside(root, manifestPath),
    `${name} resolved outside the consumer: ${manifestPath}`,
  );
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.name, name, `Wrong package installed for ${name}`);
  assert.equal(manifest.private, false);
  assert.deepEqual(Object.keys(manifest.exports).sort(), [...exports].sort());
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    for (const [dependency, version] of Object.entries(manifest[field] ?? {})) {
      assert.equal(
        name !== client && dependency !== "@ipab/gateway",
        true,
        `${name}: unexpected dependency ${dependency}`,
      );
      assert.doesNotMatch(version, /^(?:workspace|catalog|link|file):/);
    }
  }
  const dir = dirname(manifestPath);
  for (const [subpath, targets] of Object.entries(manifest.exports)) {
    if (subpath === "./package.json") continue;
    for (const file of [targets.types, targets.import]) {
      const path = await realpath(resolve(dir, file));
      assert.ok(
        inside(dir, path),
        `${name}: export file escaped package: ${file}`,
      );
    }
  }
  return { dir, manifest, manifestPath };
}

export async function verifyInstalled(root) {
  const resolveEntry = (name) =>
    fileURLToPath(import.meta.resolve(`${name}/package.json`));
  const c = await inspectPackage(root, client, resolveEntry(client), [
    ".",
    "./package.json",
  ]);
  const h = await inspectPackage(root, host, resolveEntry(host), hostExports);
  assert.equal(h.manifest.dependencies[client], c.manifest.version);
  const resolveFromHost = createRequire(h.manifestPath);
  assert.equal(
    await realpath(resolveFromHost.resolve(`${client}/package.json`)),
    c.manifestPath,
  );
  assert.throws(() => resolveFromHost.resolve("@ipab/gateway/package.json"), {
    code: "MODULE_NOT_FOUND",
  });
  for (const name of ["#gateway", "#embedded-client", "#embedded-identity"]) {
    const targets = h.manifest.imports[name];
    for (const file of [targets.types, targets.default]) {
      assert.ok(inside(h.dir, await realpath(resolve(h.dir, file))), file);
    }
    assert.ok(
      inside(h.dir, await realpath(resolveFromHost.resolve(name))),
      name,
    );
  }
  await access(resolve(h.dir, "src/windows-host-supervisor.cs"));

  const loaded = new Set();
  const hook = registerHooks({
    load(url, context, next) {
      if (url.startsWith("file:")) loaded.add(fileURLToPath(url));
      return next(url, context);
    },
  });
  try {
    assert.equal(typeof (await import(client)).L1IpcClient, "function");
    assert.ok(loaded.size > 0);
    assert.ok(
      [...loaded].every((file) => inside(c.dir, file)),
      "Local client loaded files outside its own package",
    );
    for (const subpath of hostExports.filter(
      (path) => path !== "./package.json",
    )) {
      const name = subpath === "." ? host : `${host}${subpath.slice(1)}`;
      await import(name);
    }
    for (const name of ["#gateway", "#embedded-client", "#embedded-identity"]) {
      assert.ok(
        loaded.has(resolveFromHost.resolve(name)),
        `${name} was not loaded from the embedded gateway`,
      );
    }
  } finally {
    hook.deregister();
  }
  console.log(
    "Isolated tarballs: client boundary, Host exports, declarations, embedded gateway and Windows supervisor verified",
  );
}
