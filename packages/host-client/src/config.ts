import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { HostError, syntax } from "./host-error.js";
import { managedLocations, readManagedLocation } from "./managed-location.js";

export type ConfigKey = "bundle.outputDir";
export type ConfigValue = string;
export type Source = "flag" | "env" | "user" | "default";
export type ConfigErrorCode =
  "CONFIG_IO" | "CONFIG_JSON_INVALID" | "CONFIG_INVALID";

export interface GlobalOptions {
  stateDir?: string;
  json: boolean;
}

export interface ConfigItem {
  key: ConfigKey | "state-dir";
  value: ConfigValue;
  source: Source;
}

export type ConfigDiagnosticResult =
  | {
      readonly ok: true;
      readonly config: Partial<Record<ConfigKey, ConfigValue>>;
      readonly exists: boolean;
    }
  | {
      readonly ok: false;
      readonly code: ConfigErrorCode;
      readonly message: string;
    };

export const defaults: Record<ConfigKey, ConfigValue> = {
  "bundle.outputDir": "dist",
};

export function configKey(key: string): ConfigKey {
  if (!Object.hasOwn(defaults, key)) {
    syntax(`Unknown configuration key "${key}".`);
  }
  return key as ConfigKey;
}

export function parseValue(key: ConfigKey, value: unknown): ConfigValue {
  configKey(key);
  if (typeof value === "string" && value.trim() && !value.includes("\0"))
    return value;
  return syntax(
    `Invalid value for ${key}; expected a nonempty directory path.`,
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateUserConfig(
  value: unknown,
): Partial<Record<ConfigKey, ConfigValue>> {
  if (!isPlainRecord(value)) {
    throw new HostError(
      "Malformed user configuration; config.json must contain a flat JSON object.",
      1,
      "CONFIG_INVALID",
    );
  }
  const result: Partial<Record<ConfigKey, ConfigValue>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new HostError(
        `Unknown configuration key "${key}" in config.json.`,
        1,
        "CONFIG_INVALID",
      );
    }
    const typedKey = key as ConfigKey;
    try {
      result[typedKey] = parseValue(typedKey, entry);
    } catch {
      throw new HostError(
        `Invalid value for "${typedKey}" in config.json.`,
        1,
        "CONFIG_INVALID",
      );
    }
  }
  return result;
}

export function stateLocation(
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; source: Source } {
  const value = flags.stateDir ?? env.IPAB_STATE_DIR;
  if (value !== undefined && !value.trim()) {
    syntax("State directory must be nonempty.");
  }
  const defaultLocation = () => {
    const location = managedLocations();
    return readManagedLocation(location.selection) ?? location.defaultStateDir;
  };
  return {
    path: resolve(value ?? defaultLocation()),
    source:
      flags.stateDir !== undefined
        ? "flag"
        : env.IPAB_STATE_DIR !== undefined
          ? "env"
          : "default",
  };
}

export function effectiveConfig(
  user: Partial<Record<ConfigKey, ConfigValue>>,
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): ConfigItem[] {
  const config = validateUserConfig(user);
  const key = "bundle.outputDir";
  const variable = env.IPAB_BUNDLE_OUTPUT_DIR;
  const result: ConfigItem[] = [
    {
      key,
      value:
        variable === undefined
          ? (config[key] ?? defaults[key])
          : parseValue(key, variable),
      source:
        variable !== undefined
          ? "env"
          : config[key] === undefined
            ? "default"
            : "user",
    },
  ];
  const location = stateLocation(flags, env);
  result.push({
    key: "state-dir",
    value: location.path,
    source: location.source,
  });
  return result;
}

async function readRawConfigObject(stateDir: string): Promise<
  | {
      readonly ok: true;
      readonly exists: boolean;
      readonly raw: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly code: ConfigErrorCode;
      readonly message: string;
    }
> {
  const filePath = join(stateDir, "config.json");
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "ENOENT"
    ) {
      return { ok: true, exists: false, raw: {} };
    }
    return {
      ok: false,
      code: "CONFIG_IO",
      message: "Failed to read config.json in the state directory.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return {
      ok: false,
      code: "CONFIG_JSON_INVALID",
      message: "config.json is not valid JSON.",
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      code: "CONFIG_INVALID",
      message: "config.json must contain a flat JSON object.",
    };
  }

  return { ok: true, exists: true, raw: parsed };
}

export async function diagnoseUserConfig(
  stateDir: string,
): Promise<ConfigDiagnosticResult> {
  const rawResult = await readRawConfigObject(stateDir);
  if (!rawResult.ok) {
    return rawResult;
  }
  if (!rawResult.exists) {
    return { ok: true, config: {}, exists: false };
  }
  try {
    const validated = validateUserConfig(rawResult.raw);
    return { ok: true, config: validated, exists: true };
  } catch (cause) {
    return {
      ok: false,
      code: "CONFIG_INVALID",
      message:
        cause instanceof Error
          ? cause.message
          : "Malformed user configuration in config.json.",
    };
  }
}

export async function readUserConfig(
  stateDir: string,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  const diag = await diagnoseUserConfig(stateDir);
  if (!diag.ok) {
    throw new HostError(diag.message, 1, diag.code);
  }
  return diag.config;
}

export async function readBundleConfig(
  stateDir: string,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  return readUserConfig(stateDir);
}

export async function writeUserConfig(
  stateDir: string,
  config: Partial<Record<ConfigKey, ConfigValue>>,
): Promise<void> {
  const validated = validateUserConfig(config);
  await mkdir(stateDir, { recursive: true });
  const targetPath = join(stateDir, "config.json");
  const tempPath = join(
    stateDir,
    `.config.json.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  const content = `${JSON.stringify(validated, null, 2)}\n`;
  let handle;
  try {
    handle = await open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.close();
    handle = undefined;
    await rename(tempPath, targetPath);
  } catch (cause) {
    try {
      if (handle) await handle.close();
    } catch {
      /* ignore close cleanup error */
    }
    try {
      await unlink(tempPath);
    } catch {
      /* ignore unlink cleanup error */
    }
    throw cause;
  }
}

export async function updateUserConfigKey(
  stateDir: string,
  key: ConfigKey,
  value: ConfigValue | undefined,
): Promise<Partial<Record<ConfigKey, ConfigValue>>> {
  configKey(key);
  const rawResult = await readRawConfigObject(stateDir);
  if (!rawResult.ok) {
    throw new HostError(rawResult.message, 1, rawResult.code);
  }
  const candidate: Record<string, unknown> = { ...rawResult.raw };
  if (value === undefined) {
    delete candidate[key];
  } else {
    candidate[key] = value;
  }
  const validated = validateUserConfig(candidate);
  await writeUserConfig(stateDir, validated);
  return validated;
}
