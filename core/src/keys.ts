import { createHash, randomBytes } from "node:crypto";
import {
  generateKeyPair,
  exportJWK,
  exportSPKI,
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
    pem: await exportSPKI(publicKey),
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

  /** The `/oauth2/v1/certs` shape: kid -> PEM. */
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
