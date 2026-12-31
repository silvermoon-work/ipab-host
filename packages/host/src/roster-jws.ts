import { verify } from "node:crypto";
import {
  HostApiError,
  MAX_IPC_BODY_BYTES,
  parseStrictJson,
} from "@ipab/host-client";
import { isEd25519PublicJwk, type VerifiedRoot } from "./trust-root.js";

function invalidRoster(): never {
  throw new HostApiError("INVALID_INPUT", "Malformed signed roster.", 400);
}

function decodeSegment(encoded: string): Buffer {
  const bytes = Buffer.from(encoded, "base64url");
  if (!bytes.length || bytes.toString("base64url") !== encoded) invalidRoster();
  return bytes;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    invalidRoster();
  }
  return value as Record<string, unknown>;
}

export function parseRosterU64(value: unknown): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  if (typeof value === "string" && /^(?:0|[1-9][0-9]{0,19})$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= 0xffff_ffff_ffff_ffffn) return parsed;
  }
  return invalidRoster();
}

export function parseRosterJws(raw: string) {
  if (Buffer.byteLength(raw) > MAX_IPC_BODY_BYTES) invalidRoster();
  const parts = raw.split(".", 4);
  const [headerText, payloadText, signatureText] = parts;
  if (parts.length !== 3 || !headerText || !payloadText || !signatureText) {
    invalidRoster();
  }
  const headerBytes = decodeSegment(headerText);
  const payloadBytes = decodeSegment(payloadText);
  const signature = decodeSegment(signatureText);
  if (signature.length !== 64) invalidRoster();

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = asRecord(parseStrictJson(headerBytes, MAX_IPC_BODY_BYTES));
    payload = asRecord(parseStrictJson(payloadBytes, MAX_IPC_BODY_BYTES));
  } catch {
    return invalidRoster();
  }
  if (
    header.alg !== "EdDSA" ||
    header.typ !== "ipab-roster-v1+jws" ||
    typeof header.kid !== "string" ||
    !header.kid ||
    typeof payload.root !== "string" ||
    !payload.root ||
    !Array.isArray(payload.members)
  ) {
    invalidRoster();
  }
  const members = new Set<string>();
  for (const value of payload.members as unknown[]) {
    const { deviceId, key } = asRecord(value);
    if (
      typeof deviceId !== "string" ||
      !deviceId.trim() ||
      members.has(deviceId) ||
      !isEd25519PublicJwk(key)
    ) {
      invalidRoster();
    }
    members.add(deviceId);
  }
  return {
    kid: header.kid,
    root: payload.root,
    generation: parseRosterU64(payload.generation),
    epoch: parseRosterU64(payload.epoch),
    members: members as ReadonlySet<string>,
    signedBytes: Buffer.from(`${headerText}.${payloadText}`, "ascii"),
    signature,
  };
}

export function verifyRosterJws(
  roster: ReturnType<typeof parseRosterJws>,
  root: VerifiedRoot,
) {
  if (
    roster.kid !== root.id ||
    roster.root !== root.id ||
    !verify(null, roster.signedBytes, root.publicKey, roster.signature)
  ) {
    throw new HostApiError("FORBIDDEN", "Signed roster is not trusted.", 403);
  }
  return {
    root: roster.root,
    generation: roster.generation,
    epoch: roster.epoch,
    members: roster.members,
  };
}
