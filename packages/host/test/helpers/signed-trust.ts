import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";

export function makeTrustIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { x } = publicKey.export({ format: "jwk" });
  if (!x) throw new Error("Missing Ed25519 public key");
  const jwk = { crv: "Ed25519", kty: "OKP", x };
  const id = createHash("sha256")
    .update(JSON.stringify(jwk))
    .digest("base64url");
  return { jwk, id, publicKey, privateKey };
}

export function signTrustJws(
  privateKey: KeyObject,
  header: unknown,
  payload: unknown,
) {
  return signTrustBytes(
    privateKey,
    Buffer.from(JSON.stringify(header)),
    Buffer.from(JSON.stringify(payload)),
  );
}

export function signTrustBytes(
  privateKey: KeyObject,
  header: Buffer,
  payload: Buffer,
) {
  const bytes = `${header.toString("base64url")}.${payload.toString("base64url")}`;
  return `${bytes}.${sign(null, Buffer.from(bytes, "ascii"), privateKey).toString("base64url")}`;
}

export function rosterHeader(id: string) {
  return { alg: "EdDSA", kid: id, typ: "ipab-roster-v1+jws" };
}

export function signRoster(
  root: ReturnType<typeof makeTrustIdentity>,
  generation: string,
  epoch: string,
  members: readonly {
    deviceId: string;
    key: ReturnType<typeof makeTrustIdentity>["jwk"];
  }[] = [],
  signer = root.privateKey,
) {
  return signTrustJws(signer, rosterHeader(root.id), {
    root: root.id,
    generation,
    epoch,
    members,
  });
}
