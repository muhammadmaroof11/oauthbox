import { createHash, randomBytes, sign as rsaSign, KeyObject } from "node:crypto";
import {
  generateKeyPair,
  exportJWK,
  SignJWT,
  jwtVerify,
  createLocalJWKSet,
  type JWK,
  type JWTPayload,
  type CryptoKey,
} from "jose";

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
  pem: string;
}

async function newKey(): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const kid = randomBytes(20).toString("hex"); // Google's kids are 40 hex chars
  return {
    kid,
    privateKey,
    jwk: { ...(await exportJWK(publicKey)), kid, use: "sig", alg: "RS256" },
    pem: selfSignedCert(KeyObject.from(publicKey), KeyObject.from(privateKey)),
  };
}

/** RS256 keys, newest first. Like Google, the JWKS publishes the current and the previous key. */
export class KeyRing {
  private keys: SigningKey[] = [];

  async init() {
    this.keys = [await newKey(), await newKey()];
  }

  async rotate() {
    this.keys = [await newKey(), this.keys[0]!];
  }

  jwks() {
    return { keys: this.keys.map((k) => k.jwk) };
  }

  /** The `/oauth2/v1/certs` shape: kid -> X.509 certificate PEM (allauth and google-auth parse certificates). */
  pems() {
    return Object.fromEntries(this.keys.map((k) => [k.kid, k.pem]));
  }

  async sign(claims: JWTPayload, opts: { badSignature?: boolean } = {}) {
    const current = this.keys[0]!;
    // A bad signature keeps the real kid, so verifiers find the key and then fail the signature check.
    const key = opts.badSignature ? (await newKey()).privateKey : current.privateKey;
    return new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: current.kid, typ: "JWT" }).sign(key);
  }

  async verify(token: string) {
    const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(this.jwks()), {
      algorithms: ["RS256"],
    });
    return { payload, protectedHeader };
  }
}

/** OIDC at_hash: base64url of the left half of SHA-256(access_token). */
export function atHash(accessToken: string) {
  return createHash("sha256").update(accessToken).digest().subarray(0, 16).toString("base64url");
}

// Minimal DER encoder: just enough for a self-signed X.509 v3 certificate. Node can parse certificates but not create them.
const der = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  const n = body.length;
  const len = Buffer.from(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]); // certificates stay under 64 KiB
  return Buffer.concat([Buffer.from([tag]), len, body]);
};
const seq = (...p: Buffer[]) => der(0x30, ...p);
const posInt = (b: Buffer) => der(0x02, b[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b);
const utc = (d: Date) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, "").slice(2, 14) + "Z"));
const SHA256_RSA = seq(Buffer.from("06092a864886f70d01010b", "hex"), Buffer.from("0500", "hex"));

export function selfSignedCert(publicKey: KeyObject, privateKey: KeyObject) {
  const name = seq(der(0x31, seq(Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("oauthbox")))));
  const now = Date.now();
  const tbs = seq(
    der(0xa0, posInt(Buffer.from([2]))),
    posInt(randomBytes(8)),
    SHA256_RSA,
    name,
    seq(utc(new Date(now - 86_400_000)), utc(new Date(now + 14 * 86_400_000))),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const cert = seq(tbs, SHA256_RSA, der(0x03, Buffer.from([0]), rsaSign("sha256", tbs, privateKey)));
  return `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----\n`;
}
