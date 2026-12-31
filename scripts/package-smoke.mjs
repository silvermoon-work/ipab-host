import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const manager = process.env.npm_execpath;
if (!manager || !process.env.npm_config_user_agent?.startsWith("pnpm/")) {
  throw new Error("Run package smoke via pnpm test-package-smoke");
}
const env = { ...process.env };
for (const name of [
  "NODE_PATH",
  "NODE_OPTIONS",
  "NODE_COMPILE_CACHE",
  "INIT_CWD",
])
  delete env[name];
const run = (cwd, executable, args) =>
  execFileSync(executable, args, {
    cwd,
    env,
    stdio: "inherit",
    timeout: 180_000,
  });
const pnpm = (cwd, args) =>
  /\.[cm]?js$/i.test(manager)
    ? run(cwd, process.execPath, [manager, ...args])
    : run(cwd, manager, args);

const sandbox = await realpath(
  await mkdtemp(join(tmpdir(), "ipab-host-pack-")),
);
try {
  const artifacts = join(sandbox, "artifacts");
  await mkdir(artifacts);
  for (const name of ["host-client", "host"]) {
    pnpm(fileURLToPath(new URL(`../packages/${name}/`, import.meta.url)), [
      "pack",
      "--pack-destination",
      artifacts,
    ]);
  }
  const tarballs = (await readdir(artifacts)).filter((name) =>
    name.endsWith(".tgz"),
  );
  const client = tarballs.find((name) => name.startsWith("ipab-host-client-"));
  const host = tarballs.find(
    (name) => name.startsWith("ipab-host-") && name !== client,
  );
  if (tarballs.length !== 2 || !client || !host)
    throw new Error("Expected exactly two public package tarballs");
  const clientFile = `file:artifacts/${client}`;
  const hostFile = `file:artifacts/${host}`;
  const { version: nodeTypes } = JSON.parse(
    await readFile(
      new URL(import.meta.resolve("@types/node/package.json")),
      "utf8",
    ),
  );
  await writeFile(
    join(sandbox, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: { "@ipab/host-client": clientFile, "@ipab/host": hostFile },
      devDependencies: { "@types/node": nodeTypes },
    }),
  );
  // Resolve the workspace dependency to the packed client, not a registry copy.
  await writeFile(
    join(sandbox, "pnpm-workspace.yaml"),
    `overrides:\n  "@ipab/host>@ipab/host-client": "${clientFile}"\n`,
  );
  await copyFile(
    new URL("./lib/package-smoke-probe.mjs", import.meta.url),
    join(sandbox, "probe.mjs"),
  );
  await writeFile(
    join(sandbox, "verify.mjs"),
    'import { verifyInstalled } from "./probe.mjs";\nawait verifyInstalled(import.meta.dirname);\n',
  );
  await writeFile(
    join(sandbox, "consumer.ts"),
    `import type { L1Host, ActivityView } from "@ipab/host";
import type { L1IpcClient, TrustInstallRequest } from "@ipab/host-client";
import type * as managed from "@ipab/host/managed-service";
export type PublicEntries = [L1Host, ActivityView, L1IpcClient, TrustInstallRequest, typeof managed];
`,
  );
  pnpm(sandbox, [
    "install",
    "--ignore-scripts",
    "--registry=https://registry.npmjs.org/",
  ]);
  run(sandbox, process.execPath, ["verify.mjs"]);
  run(sandbox, process.execPath, [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--ignoreConfig",
    "--module",
    "NodeNext",
    "--target",
    "ES2022",
    "--types",
    "node",
    "--strict",
    "--noEmit",
    "consumer.ts",
  ]);
} finally {
  await rm(sandbox, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}
