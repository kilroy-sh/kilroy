import { createHmac, timingSafeEqual } from "node:crypto";

export const DOWNLOAD_GRANT_TTL_MS = 10 * 60 * 1000;

/**
 * Short-lived, stateless read grant for one object. Lets a caller without
 * member credentials (an agent running `curl`) fetch `/o/:id` — the grant in
 * the query string is the bearer. Format: `<expiry-ms>.<hmac-hex>`.
 *
 * Signed with BETTER_AUTH_SECRET under a fixed label so the MAC can't be
 * confused with anything else that secret signs.
 */
function mac(projectId: string, objectId: string, expiresAtMs: number): Buffer {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is required to sign download grants");
  return createHmac("sha256", secret)
    .update(`kilroy-object-download-v1\n${projectId}\n${objectId}\n${expiresAtMs}`)
    .digest();
}

export function signDownloadGrant(projectId: string, objectId: string, expiresAtMs: number): string {
  return `${expiresAtMs}.${mac(projectId, objectId, expiresAtMs).toString("hex")}`;
}

export function verifyDownloadGrant(
  grant: string | undefined,
  projectId: string,
  objectId: string,
  nowMs: number = Date.now(),
): boolean {
  if (!grant) return false;
  const m = /^(\d{1,15})\.([0-9a-f]{64})$/.exec(grant);
  if (!m) return false;
  const expiresAtMs = Number(m[1]);
  if (expiresAtMs <= nowMs) return false;
  return timingSafeEqual(Buffer.from(m[2]!, "hex"), mac(projectId, objectId, expiresAtMs));
}
