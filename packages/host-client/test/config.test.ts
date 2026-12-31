import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  configKey,
  diagnoseUserConfig,
  effectiveConfig,
  parseValue,
  readBundleConfig,
  readUserConfig,
  stateLocation,
  updateUserConfigKey,
  validateUserConfig,
  writeUserConfig,
} from "../src/index.js";

describe("Local configuration", { tags: ["unit"] }, () => {
  it("uses the only persisted key with env, user and default precedence", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-cfg-"));
    const flags = { stateDir: dir, json: false };
    try {
      expect(await diagnoseUserConfig(dir)).toEqual({
        ok: true,
        config: {},
        exists: false,
      });
      expect(effectiveConfig(await readBundleConfig(dir), flags, {})).toEqual([
        { key: "bundle.outputDir", value: "dist", source: "default" },
        { key: "state-dir", value: path.resolve(dir), source: "flag" },
      ]);
      await writeUserConfig(dir, { "bundle.outputDir": "user-out" });
      expect(await readBundleConfig(dir)).toEqual({
        "bundle.outputDir": "user-out",
      });
      expect(
        effectiveConfig(await readUserConfig(dir), flags, {})[0],
      ).toMatchObject({
        value: "user-out",
        source: "user",
      });
      expect(
        effectiveConfig(await readUserConfig(dir), flags, {
          IPAB_BUNDLE_OUTPUT_DIR: "env-out",
        })[0],
      ).toMatchObject({ value: "env-out", source: "env" });
      await updateUserConfigKey(dir, "bundle.outputDir", undefined);
      expect(await readUserConfig(dir)).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown keys before resolving or writing configuration, without exposing values", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-cfg-"));
    const file = path.join(dir, "config.json");
    const key = "obsolete.enabled";
    const config = {
      "bundle.outputDir": "valid-output",
      [key]: "value-not-for-errors",
    };
    const unknownError = { code: "CONFIG_INVALID" };
    try {
      const original = JSON.stringify(config);
      await writeFile(file, original);
      expect(() => configKey(key)).toThrow(/Unknown configuration key/);
      // @ts-expect-error Exercise untyped JavaScript callers.
      expect(() => parseValue(key, "value-not-for-errors")).toThrow(
        /Unknown configuration key/,
      );
      await expect(
        // @ts-expect-error Exercise untyped JavaScript callers deleting an unknown key.
        updateUserConfigKey(dir, key, undefined),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(readUserConfig(dir)).rejects.toMatchObject(unknownError);
      await expect(readBundleConfig(dir)).rejects.toMatchObject(unknownError);
      await expect(writeUserConfig(dir, config)).rejects.toMatchObject(
        unknownError,
      );
      await expect(
        updateUserConfigKey(dir, "bundle.outputDir", "new"),
      ).rejects.toMatchObject(unknownError);
      expect(() =>
        effectiveConfig(
          config,
          { json: false },
          { IPAB_BUNDLE_OUTPUT_DIR: "override" },
        ),
      ).toThrow(/obsolete\.enabled/);
      const diagnostic = await diagnoseUserConfig(dir);
      expect(diagnostic).toMatchObject({ ok: false, ...unknownError });
      expect(JSON.stringify(diagnostic)).toContain(key);
      expect(JSON.stringify(diagnostic)).not.toContain(config[key]);
      expect(await readFile(file, "utf8")).toBe(original);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes malformed values, JSON and I/O; supports repair of the known key", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ipab-cfg-"));
    const file = path.join(dir, "config.json");
    try {
      for (const invalid of [" ", "bad\0path", 1, null]) {
        expect(() => parseValue("bundle.outputDir", invalid)).toThrow(
          /nonempty directory path/,
        );
      }
      expect(() => validateUserConfig([])).toThrow(/flat JSON object/);
      await writeFile(file, '{"bundle.outputDir":false}');
      await expect(readBundleConfig(dir)).rejects.toMatchObject({
        code: "CONFIG_INVALID",
      });
      await updateUserConfigKey(dir, "bundle.outputDir", "repaired");
      expect(await readUserConfig(dir)).toEqual({
        "bundle.outputDir": "repaired",
      });
      const truncated = '{"bundle.outputDir":';
      await writeFile(file, truncated);
      await expect(
        updateUserConfigKey(dir, "bundle.outputDir", "new"),
      ).rejects.toMatchObject({ code: "CONFIG_JSON_INVALID" });
      expect(await readFile(file, "utf8")).toBe(truncated);
      await rm(file);
      await mkdir(file);
      await expect(readUserConfig(dir)).rejects.toMatchObject({
        code: "CONFIG_IO",
      });
      await expect(
        writeUserConfig(dir, { "bundle.outputDir": "new" }),
      ).rejects.toThrow();
      expect(
        stateLocation({ json: false }, { IPAB_STATE_DIR: dir }).source,
      ).toBe("env");
      expect(stateLocation({ json: false }, {}).source).toBe("default");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
