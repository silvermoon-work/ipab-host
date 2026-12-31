import { randomUUID } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import type { RootClient } from "@ipab/host-client";
import { CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import * as raw from "multiformats/codecs/raw";
import { sha256 as multihash } from "multiformats/hashes/sha2";
import { expect, it } from "vitest";
import {
  assertPhysical,
  bind,
  carBlocks,
  physicalBlocks,
  sha256,
  target,
  withNativeHost,
} from "./helpers/h6-native.js";

type Blocks = Awaited<ReturnType<typeof carBlocks>>;

async function exercise(mode: "manual" | "auto") {
  const started = performance.now();
  const signal = AbortSignal.timeout(45_000);
  const manual = mode === "manual";
  await withNativeHost(
    mode,
    manual,
    async ({ wb, ipc, kernel, blocksDir, rounds, live }) => {
      const lease = await wb.createTemporaryRoot(
        { cid: null, ttlMs: 120_000 },
        { signal },
      );
      const root = lease.client;
      const priv = ipc.localContent.private;
      const log = (phase: string, detail: object) => {
        console.log(
          "H6 fast",
          JSON.stringify({
            mode,
            phase,
            ms: Math.round(performance.now() - started),
            ...detail,
          }),
        );
      };
      const data = (label: string) => Buffer.from(`${label}:${randomUUID()}`);
      const upload = (client: RootClient, bytes: Buffer) =>
        client.uploadFile(bytes, { signal });
      const snapshot = (client: RootClient) =>
        client.content.snapshot({ signal });
      const controls = new Map<
        string,
        { client: RootClient; leaf: string; bytes: Buffer }
      >();
      async function control(client: RootClient, leaf: string, bytes: Buffer) {
        const { cid } = await upload(client, bytes);
        const { headCid } = await client.content.commit(
          {
            expectedHead: (await snapshot(client)).headCid,
            changes: [bind(leaf, cid)],
          },
          { signal },
        );
        controls.set(headCid, { client, leaf, bytes });
        return cid;
      }

      try {
        const shared = data("shared");
        const sharedCid = await control(wb, "/shared", shared);
        await control(priv, "/private", data("private"));
        const old = await upload(root, data("old"));
        const nextBytes = data("new");
        const next = await upload(root, nextBytes);
        const a = await root.content.commit(
          {
            expectedHead: (await snapshot(root)).headCid,
            changes: [bind("/shared", sharedCid), bind("/old/leaf", old.cid)],
          },
          { signal },
        );
        const oldBlocks = await carBlocks(root, "/", a.headCid, signal);

        const stagingBytes = data("unbound staging");
        const stagingCid = CID.createV1(
          raw.code,
          await multihash.digest(stagingBytes),
        );
        const { writer, out } = CarWriter.create(stagingCid);
        const [stagingCar] = await Promise.all([
          buffer(out),
          (async () => {
            await writer.put({ cid: stagingCid, bytes: stagingBytes });
            await writer.close();
          })(),
        ]);
        const stagingStart = performance.now();
        const stagingWall = Date.now();
        const staged = await root.uploadCar(stagingCar, { signal });
        expect(staged.cid).toBe(stagingCid.toString());
        const stageUntil =
          stagingStart + Date.parse(staged.protectedUntil) - stagingWall;
        expect(stageUntil - stagingStart).toBeGreaterThanOrEqual(11_950);
        expect(stageUntil).toBeLessThan(performance.now() + 12_500);

        const replaceStart = performance.now();
        const b = await root.content.commit(
          {
            expectedHead: a.headCid,
            changes: [
              { kind: "remove", path: "/old", expect: { kind: "any" } },
              bind("/new/leaf", next.cid),
            ],
          },
          { signal },
        );
        const replaceEnd = performance.now();
        const mark = rounds.length;
        expect(b.previousHead).toBe(a.headCid);
        controls.set(b.headCid, {
          client: root,
          leaf: "/new/leaf",
          bytes: nextBytes,
        });
        const kept: Blocks = new Map();
        for (const [head, { client }] of controls) {
          for (const [cid, block] of await carBlocks(client, "/", head, signal))
            kept.set(cid, block);
        }
        expect(kept.has(sharedCid)).toBe(true);
        const removed = new Map(
          [...oldBlocks].filter(([cid]) => !kept.has(cid)),
        );
        expect(removed.has(a.headCid)).toBe(true);
        expect(removed.has(old.cid)).toBe(true);
        removed.set(staged.cid, {
          size: stagingBytes.length,
          digest: sha256(stagingBytes),
          codec: 0x55,
        });
        const headUntil = replaceStart + 15_000;
        const safeSweep = Math.max(stageUntil, replaceEnd + 15_000) + 1_000;
        log("replace", {
          a: a.headCid,
          b: b.headCid,
          staged: staged.cid,
          stageUntil,
          replaceStart,
          replaceEnd,
          headUntil,
          safeSweep,
          removed: [...removed.keys()],
          kept: [...kept.keys()],
        });
        await assertPhysical(blocksDir, removed, `${mode}-initial`, true);

        const source = manual ? "manual" : "timer";
        const completed = (index: number, generation?: string) =>
          rounds
            .slice(index)
            .filter(
              ({ line }) =>
                line.includes(`sources=${source} `) &&
                line.includes('result="complete"') &&
                (generation === undefined ||
                  line.includes(`generation=Some(${generation})`)),
            );
        async function sweep(index: number) {
          const report = manual
            ? await kernel.gc.run({}, { signal })
            : undefined;
          while (completed(index, report?.generation).length === 0) {
            live();
            await sleep(100, undefined, { signal });
          }
        }
        await sweep(mark);
        await assertPhysical(blocksDir, removed, `${mode}-protected`, true);
        await assertPhysical(
          blocksDir,
          kept,
          `${mode}-protected-controls`,
          true,
        );
        expect(performance.now()).toBeLessThan(Math.min(stageUntil, headUntil));

        const missing = new Set<string>();
        let nextSweep = manual ? safeSweep : Infinity;
        for (;;) {
          live();
          signal.throwIfAborted();
          if (performance.now() >= nextSweep) {
            await sweep(rounds.length);
            nextSweep = performance.now() + 1_000;
          }
          for (const cid of removed.keys()) {
            const observed = performance.now();
            if (
              !missing.has(cid) &&
              (await physicalBlocks(blocksDir, cid)).length === 0
            ) {
              expect(observed, cid).toBeGreaterThanOrEqual(
                cid === staged.cid ? stageUntil : headUntil,
              );
              missing.add(cid);
              log("first-missing", { cid, rounds: completed(mark).length });
            }
          }
          if (
            missing.size === removed.size &&
            performance.now() >= safeSweep &&
            completed(mark).some(({ at }) => at >= safeSweep - 1_000)
          )
            break;
          await sleep(250, undefined, { signal });
        }

        expect(
          rounds
            .slice(mark)
            .every(({ line }) => line.includes(`sources=${source} `)),
        ).toBe(true);
        await assertPhysical(blocksDir, removed, `${mode}-reclaimed`, false);
        await assertPhysical(blocksDir, kept, `${mode}-survivors`, true);
        for (const [head, { client, leaf, bytes }] of controls) {
          expect((await snapshot(client)).headCid).toBe(head);
          const { stream } = await client.downloadFile({
            target: target(leaf),
            signal,
          });
          try {
            expect(await buffer(stream)).toEqual(bytes);
          } finally {
            stream.destroy();
          }
        }
        expect(
          await buffer(
            (await root.downloadFile({ target: target("/shared"), signal }))
              .stream,
          ),
        ).toEqual(shared);
        log("verified", {
          rounds: completed(mark).length,
          reclaimed: missing.size,
          surviving: kept.size,
        });
      } finally {
        await lease.release({ signal: AbortSignal.timeout(5_000) });
      }
    },
    "fast",
  );
  console.log(
    "H6 fast total",
    JSON.stringify({ mode, ms: Math.round(performance.now() - started) }),
  );
}

for (const mode of ["manual", "auto"] as const) {
  it(
    `proves ${mode} physical GC on the real kernel`,
    {
      tags: ["release-e2e"],
      timeout: 60_000,
    },
    () => exercise(mode),
  );
}
