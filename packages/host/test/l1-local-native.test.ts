import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { L1IpcClient, MAX_IPC_BODY_BYTES } from "@ipab/host-client";
import { CarWriter } from "@ipld/car";
import * as pb from "@ipld/dag-pb";
import { CID, varint } from "multiformats";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { doctorDevice } from "../src/doctor.js";
import { getWorkbenchLockPath } from "../src/l1-endpoint.js";
import { L1Host } from "../src/l1-host.js";
import {
  makeTrustIdentity,
  signRoster,
  signTrustJws,
} from "./helpers/signed-trust.js";

async function uploadApplication(client: L1IpcClient): Promise<string> {
  const block = async (codec: number, bytes: Uint8Array) => ({
    cid: CID.createV1(codec, await sha256.digest(bytes)),
    bytes,
  });
  const sources = [
    [
      ".bundle.yaml",
      "title: Native local Activity\nentry: index.mjs\ntype: type.yaml\n",
    ],
    [
      "index.mjs",
      `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.kind === "stop") process.exit(0);
  if (message.kind === "request") {
    console.log(JSON.stringify({ kind: "response", id: message.id, payload: message.payload }));
  }
});`,
    ],
    ["type.yaml", "contentType: text/javascript\n"],
  ] as const;
  const files = await Promise.all(
    sources.map(async ([name, text]) => {
      const leaf = await block(0x55, Buffer.from(text));
      const size = varint.encodeTo(
        leaf.bytes.length,
        new Uint8Array(varint.encodingLength(leaf.bytes.length)),
      );
      // UnixFS File with one raw data block and its filesize/blocksize.
      const node = await block(
        pb.code,
        pb.encode({
          Data: Uint8Array.from([8, 2, 24, ...size, 32, ...size]),
          Links: [{ Name: "", Hash: leaf.cid, Tsize: leaf.bytes.length }],
        }),
      );
      return { name, leaf, node };
    }),
  );
  const root = await block(
    pb.code,
    pb.encode({
      Data: Uint8Array.of(8, 1),
      Links: files.map(({ name, leaf, node }) => ({
        Name: name,
        Hash: node.cid,
        Tsize: node.bytes.length + leaf.bytes.length,
      })),
    }),
  );
  const { out, writer } = CarWriter.create([root.cid]);
  const [car] = await Promise.all([
    buffer(Readable.from(out)),
    (async () => {
      for (const entry of [
        root,
        ...files.flatMap(({ node, leaf }) => [node, leaf]),
      ])
        await writer.put(entry);
      await writer.close();
    })(),
  ]);
  expect((await client.uploadCar(car)).cid).toBe(root.cid.toString());
  return root.cid.toString();
}

function tcpListeners(pids: number[]): string[] {
  let owned: string[];
  if (process.platform === "win32") {
    const output = execFileSync("netstat.exe", ["-ano"], { encoding: "utf8" });
    expect(output).toMatch(/Active Connections/i);
    owned = output.split(/\r?\n/).filter((line) => {
      const fields = line.trim().split(/\s+/);
      return (
        fields[0] === "TCP" &&
        fields[3] === "LISTENING" &&
        pids.includes(Number(fields[4]))
      );
    });
  } else if (process.platform === "darwin") {
    const probe = spawnSync(
      "lsof",
      ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-Fn"],
      { encoding: "utf8" },
    );
    expect(probe.error).toBeUndefined();
    expect(probe.stderr).toBe("");
    expect([0, 1]).toContain(probe.status);
    owned = probe.stdout.split("\n").filter((line) => line.startsWith("n"));
    if (probe.status === 0) expect(owned.length).toBeGreaterThan(0);
  } else {
    const output = execFileSync("ss", ["-H", "-ltnp"], { encoding: "utf8" });
    owned = output
      .split("\n")
      .filter((line) => pids.some((pid) => line.includes(`pid=${pid},`)));
  }
  return owned;
}

function assertNoTcpListeners(phase: string, kernelPid: number): void {
  const pids = [process.pid, kernelPid];
  for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
  expect(tcpListeners(pids)).toEqual([]);
  console.log("Native TCP LISTEN (IPv4/IPv6)", {
    phase,
    platform: process.platform,
    pids,
    owned: 0,
  });
}

async function startLocalHost(host: L1Host) {
  const started = await host.start();
  const ipc = new L1IpcClient({ endpoint: started.endpoint });
  const status = await ipc.hostStatus();
  expect(Object.keys(status).sort()).toEqual(
    [
      "capabilities",
      "deviceId",
      "endpoint",
      "kernel",
      "l1ApiVersion",
      "shutdownFence",
      "stateDir",
      "stateHash",
      "trustUnavailable",
      "watchdog",
      "workbenchRunId",
    ].sort(),
  );
  expect(status.kernel?.implementation.version).toBe("0.4.0-rc.2");
  expect(status.watchdog.state).toBe("healthy");
  const pid = status.watchdog.pid;
  if (!pid) throw new Error("Missing live kernel PID");
  return { ipc, status, pid };
}

describe("Native local-only L1", { tags: ["release-e2e"] }, () => {
  it("detects an ephemeral loopback listener in an independent process", async () => {
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import { createServer, Server } from "node:net";
import assert from "node:assert/strict";
const original = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  assert.equal(args[0], 0);
  assert.equal(args[1], "127.0.0.1");
  return original.apply(this, args);
};
createServer().listen(0, "127.0.0.1", () => console.log("ready"));
`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const stopped = once(child, "exit");
    try {
      const [message]: [Buffer] = (await once(child.stdout, "data", {
        signal: AbortSignal.timeout(4_000),
      })) as [Buffer];
      expect(message.toString().trim()).toBe("ready");
      if (!child.pid) throw new Error("Missing positive-control PID");
      expect(tcpListeners([child.pid])).toHaveLength(1);
    } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null)
        child.kill();
      await stopped;
    }
  });

  it(
    "verifies and persists local Trust, with IPC-only Activity lifecycle across a restart",
    { timeout: 90_000 },
    async () => {
      const fixture = await mkdtemp(path.join(tmpdir(), "ipab-local-"));
      const stateDir = path.join(fixture, "s");
      const trustRoot = path.join(fixture, "root.json");
      const root = makeTrustIdentity();
      const device = makeTrustIdentity();
      const host = new L1Host({
        stateDir,
        trustRoot,
        initTrust: true,
        maintenanceIntervalMs: 0,
        activityOptions: { backgroundIdleTtlMs: 0 },
      });
      const original = Object.getOwnPropertyDescriptor(
        Server.prototype,
        "listen",
      )?.value as Server["listen"];
      const attempts: unknown[] = [];
      const listener = vi
        .spyOn(Server.prototype, "listen")
        .mockImplementation(function (this: Server, ...args) {
          attempts.push(args[0]);
          return original.apply(this, args);
        });
      try {
        await writeFile(trustRoot, JSON.stringify(root.jwk));
        await chmod(trustRoot, 0o400);
        const { ipc, status, pid } = await startLocalHost(host);
        const doctor = await doctorDevice(stateDir, process.env, {
          signal: AbortSignal.timeout(10_000),
        });
        expect(doctor.ready).toBe(true);
        expect(doctor.checks.map(({ id }) => id)).toEqual([
          "state-dir",
          "kernel-binary",
          "kernel-daemon",
        ]);
        if (process.platform === "win32") {
          expect(status.endpoint).toMatch(/^\\\\\.\\pipe\\/);
        } else {
          const [endpoint, dir] = await Promise.all([
            lstat(status.endpoint),
            lstat(path.dirname(status.endpoint)),
          ]);
          expect(endpoint.isSocket()).toBe(true);
          expect(endpoint.uid).toBe(process.geteuid?.());
          expect(dir.uid).toBe(endpoint.uid);
          expect(dir.mode & 0o077).toBe(0);
        }

        expect(await ipc.trustInspect()).toMatchObject({
          root: root.id,
          roster: null,
        });
        const members = [{ deviceId: status.deviceId, key: device.jwk }];
        const first = signRoster(root, "1", "1", members);
        const firstAuthority = {
          root: root.id,
          generation: "1",
          epoch: "1",
          roster: first,
        };
        expect(await ipc.trustInstall({ roster: first })).toEqual(
          firstAuthority,
        );
        expect(await ipc.trustInspect()).toEqual(firstAuthority);

        const appCid = await uploadApplication(ipc);
        const openActivity = async (
          client: L1IpcClient,
          kernelPid: number,
          phase: string,
        ) => {
          const opened = await client.activityOpen({ appCid });
          expect(opened).not.toHaveProperty("webUrl");
          expect(opened).toMatchObject({
            attachmentId: null,
            disposition: "created",
          });
          assertNoTcpListeners(phase, kernelPid);
          expect(
            (await client.activityInspect(opened.activityId)).activity
              .processState,
          ).toBe("running");
          const payload = {
            data: Buffer.from("local roundtrip").toString("base64url"),
          };
          expect(
            await client.activityRequest({
              activityId: opened.activityId,
              payload,
            }),
          ).toEqual(payload);
          return opened.activityId;
        };
        const verdict = await ipc.trustEvaluate({ appCid });
        const decision = signTrustJws(
          device.privateKey,
          { alg: "EdDSA", kid: device.id, typ: "ipab-decision-v1+jws" },
          {
            root: root.id,
            epoch: "1",
            appCid,
            deviceId: null,
            action: "approve",
            counter: "1",
            barrier: verdict.barrier,
          },
        );
        expect(await ipc.trustApply({ decision })).toEqual({ changed: true });
        const activity = await openActivity(ipc, pid, "activity-open");
        for (const write of [
          () =>
            ipc.activityAttach({ activityId: activity, participantId: "test" }),
          () => ipc.activityHeartbeat({ attachmentId: "test" }),
          () => ipc.activityDetach("test"),
        ])
          await expect(write()).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
        await ipc.activitySuspend(activity);
        await ipc.activityKill(activity);
        const idle = await openActivity(ipc, pid, "unattached");
        await host.runMaintenanceTick();
        expect(
          await ipc.activityWait({ activityId: idle, timeoutMs: 1_000 }),
        ).toMatchObject({ terminated: true, reason: "reclaimed" });
        assertNoTcpListeners("before-stop", pid);
        await host.stop();
        await expect(
          lstat(getWorkbenchLockPath(stateDir)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          ipc.hostStatus({ signal: AbortSignal.timeout(3_000) }),
        ).rejects.toThrow();
        expect(() => process.kill(pid, 0)).toThrow();

        const restarted = await startLocalHost(host);
        expect(restarted.status.workbenchRunId).not.toBe(status.workbenchRunId);
        expect(await restarted.ipc.trustInspect()).toEqual(firstAuthority);
        const afterRestart = await openActivity(
          restarted.ipc,
          restarted.pid,
          "after-restart",
        );
        await restarted.ipc.activityKill(afterRestart);
        const second = signRoster(root, "2", "1", members);
        const bad = signRoster(root, "2", "1", members, device.privateKey);
        await expect(
          restarted.ipc.trustInstall({ roster: bad }),
        ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
        for (const [operation, input] of [
          ["install", { roster: " " }],
          ["install", { roster: 42 }],
          ["install", { roster: second, decision }],
          [
            "install",
            {
              roster: second,
              root: root.id,
              publicKey: root.jwk,
              path: trustRoot,
            },
          ],
          ["apply", { roster: second }],
          ["apply", { decision, roster: second }],
        ] as const) {
          await expect(
            restarted.ipc.requestJson("POST", `/v1/trust/${operation}`, input),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
        }
        await expect(
          restarted.ipc.trustInstall({
            roster: "a".repeat(MAX_IPC_BODY_BYTES),
          }),
        ).rejects.toMatchObject({ statusCode: 413 });
        expect(await restarted.ipc.trustInspect()).toEqual(firstAuthority);
        const replay = await restarted.ipc
          .trustInstall({ roster: first })
          .catch((error: unknown) => error);
        if (replay instanceof Error) {
          expect(replay).toMatchObject({ code: "trust.generationConflict" });
        } else {
          expect(replay).toEqual(firstAuthority);
        }
        const secondAuthority = {
          ...firstAuthority,
          generation: "2",
          roster: second,
        };
        expect(await restarted.ipc.trustInstall({ roster: second })).toEqual(
          secondAuthority,
        );
        expect(await restarted.ipc.trustInspect()).toEqual(secondAuthority);
        assertNoTcpListeners("before-final-stop", restarted.pid);
        await host.stop();
        await expect(
          restarted.ipc.hostStatus({ signal: AbortSignal.timeout(3_000) }),
        ).rejects.toThrow();
        expect(() => process.kill(restarted.pid, 0)).toThrow();
        if (process.platform === "win32") {
          // The ACL-protected pipe is created through Win32, not net.Server.
          expect(attempts).toEqual([]);
        } else {
          expect(attempts).toEqual([
            { path: status.endpoint },
            { path: restarted.status.endpoint },
          ]);
        }
      } finally {
        listener.mockRestore();
        await host.stop();
        await rm(fixture, { recursive: true, force: true });
      }
    },
  );

  it(
    "starts without a root but cannot install a signed roster",
    { timeout: 45_000 },
    async () => {
      const fixture = await mkdtemp(path.join(tmpdir(), "ipab-local-unset-"));
      const stateDir = path.join(fixture, "state");
      const host = new L1Host({ stateDir, initTrust: true });
      try {
        const { ipc, status } = await startLocalHost(host);
        expect(status.trustUnavailable).toBe(true);
        await expect(
          ipc.trustInstall({ roster: "invalid" }),
        ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
        await expect(
          ipc.trustInstall({
            roster: signRoster(makeTrustIdentity(), "1", "1"),
          }),
        ).rejects.toMatchObject({
          code: "TRUST_UNAVAILABLE",
          statusCode: 503,
        });
      } finally {
        await host.stop();
        await rm(fixture, { recursive: true, force: true });
      }
    },
  );
});
