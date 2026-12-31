import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseRosterJws, verifyRosterJws } from "../src/roster-jws.js";
import {
  makeTrustIdentity,
  rosterHeader,
  signRoster,
  signTrustBytes,
  signTrustJws,
} from "./helpers/signed-trust.js";

describe("Local signed roster", { tags: ["unit"] }, () => {
  const root = makeTrustIdentity();
  const member = { deviceId: "dev-1", key: makeTrustIdentity().jwk };
  const header = rosterHeader(root.id);
  const payload = {
    root: root.id,
    generation: "1",
    epoch: 0,
    members: [member],
  };
  const check = (raw: string) => verifyRosterJws(parseRosterJws(raw), root);
  const signed = signTrustJws(root.privateKey, header, payload);

  it("verifies the L0 roster and accepts the full uint64 range", () => {
    expect(check(signed)).toEqual({
      root: root.id,
      generation: 1n,
      epoch: 0n,
      members: new Set(["dev-1"]),
    });
    expect(check(signRoster(root, "18446744073709551615", "0"))).toMatchObject({
      generation: 18446744073709551615n,
      epoch: 0n,
    });
  });

  it("rejects foreign roots, wrong keys and tampering of the original signed bytes", () => {
    const [h, p, sig] = signed.split(".");
    const other = makeTrustIdentity();
    const changedPayload = Buffer.from(
      JSON.stringify({ ...payload, epoch: 2 }),
    ).toString("base64url");
    const wrongSignature = generateKeyPairSync("ed25519").privateKey;
    for (const raw of [
      signRoster(other, "1", "1"),
      signTrustJws(root.privateKey, { ...header, kid: other.id }, payload),
      signTrustJws(root.privateKey, header, { ...payload, root: other.id }),
      signTrustJws(wrongSignature, header, payload),
      `${h}.${changedPayload}.${sig}`,
      `${h}.${p}.${Buffer.alloc(64).toString("base64url")}`,
    ]) {
      expect(() => check(raw)).toThrow(
        expect.objectContaining({ code: "FORBIDDEN", statusCode: 403 }),
      );
    }
    expect(() =>
      verifyRosterJws(parseRosterJws(signed), {
        id: root.id,
        publicKey: other.publicKey,
      }),
    ).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  });

  it("rejects noncanonical compact encoding, malformed JSON, counters, and members", () => {
    const [h, p, sig] = signed.split(".");
    const bytes = Buffer.from(JSON.stringify(header));
    for (const raw of [
      "",
      ".",
      `${signed}.`,
      `${h}=.${p}.${sig}`,
      `${h}.${p}.AA`,
      signTrustBytes(root.privateKey, bytes, Buffer.from([0xff])),
      signTrustBytes(root.privateKey, bytes, Buffer.from("{")),
      signTrustBytes(
        root.privateKey,
        bytes,
        Buffer.from('{"epoch":0,"epoch":1}'),
      ),
      ...[
        { ...header, alg: "none" },
        { ...header, typ: "other" },
        { ...header, kid: undefined },
      ].map((invalid) => signTrustJws(root.privateKey, invalid, payload)),
      ...[
        { generation: undefined },
        { epoch: "01" },
        { epoch: "18446744073709551616" },
        { generation: 9007199254740992 },
        { root: undefined },
        { members: undefined },
        { members: [member, member] },
        { members: [{ ...member, deviceId: "" }] },
        { members: [{ ...member, key: { ...member.key, x: "bad" } }] },
        { members: [{ ...member, key: { ...member.key, d: "private" } }] },
      ].map((invalid) =>
        signTrustJws(root.privateKey, header, { ...payload, ...invalid }),
      ),
    ]) {
      expect(() => check(raw)).toThrow(
        expect.objectContaining({ code: "INVALID_INPUT", statusCode: 400 }),
      );
    }
  });
});
