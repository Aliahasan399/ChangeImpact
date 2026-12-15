import { createSign } from "node:crypto";
import { GitHubIntegrationError } from "./errors.js";

/**
 * GitHub App JWT (RS256): `iat` backdated 60 s for clock skew, `exp`
 * 9 minutes out (GitHub caps at 10). The private key comes from secret
 * configuration outside the repository and is never logged.
 */
export interface AppJwtOptions {
  appId: string;
  privateKeyPem: string;
  /** Seconds since epoch; injectable for tests. */
  nowSeconds?: number;
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");
}

export function createAppJwt(options: AppJwtOptions): string {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(
    JSON.stringify({ iat: now - 60, exp: now + 540, iss: options.appId }),
  );
  const signingInput = `${header}.${payload}`;
  let signature: Buffer;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    signature = signer.sign(options.privateKeyPem);
  } catch {
    throw new GitHubIntegrationError(
      "github_auth_failed",
      "GitHub App authentication failed.",
    );
  }
  return `${signingInput}.${base64url(signature)}`;
}
