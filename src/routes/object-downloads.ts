import { Hono } from "hono";
import type { Env } from "../types";
import { client } from "../db";
import { getBaseUrl } from "../lib/url";
import { DOWNLOAD_GRANT_TTL_MS, signDownloadGrant } from "../lib/download-grant";

const MAX_URLS = 20;

// Object id = the UUID following the last `/o/` in an object URL. A bare
// UUID is accepted too, so callers holding only the id don't have to rebuild
// the URL.
const OBJECT_REF = /(?:^|\/o\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i;

/**
 * Local filename for `curl -o`. The stored filename is uploader-controlled
 * and ends up inside a shell command an agent will run, so anything outside
 * a conservative charset is replaced — no quotes, slashes, or spaces survive.
 */
function safeLocalName(filename: string | null, objectId: string): string {
  const cleaned = (filename ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^[.-]+/, "")
    .slice(0, 200);
  return cleaned || objectId;
}

export const objectDownloadsRouter = new Hono<Env>();

objectDownloadsRouter.post("/", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { urls?: unknown };
  const urls = body.urls;
  if (
    !Array.isArray(urls) ||
    urls.length < 1 ||
    urls.length > MAX_URLS ||
    !urls.every((u) => typeof u === "string")
  ) {
    return c.text(`urls must be an array of 1 to ${MAX_URLS} object URLs`, 400);
  }

  const projectId = c.get("projectId");
  const accountSlug = c.get("accountSlug");
  const projectSlug = c.get("projectSlug");
  const baseUrl = getBaseUrl(c.req.url);

  const ids = (urls as string[]).map((u) => OBJECT_REF.exec(u.trim())?.[1]?.toLowerCase() ?? null);
  const wanted = [...new Set(ids.filter((id): id is string => id !== null))];
  const rows = wanted.length
    ? await client.unsafe(
        `SELECT id, mime, size_bytes, sha256, filename
         FROM objects WHERE project_id = $1 AND id = ANY($2::text[])`,
        [projectId, wanted],
      )
    : [];
  const byId = new Map(rows.map((r) => [r.id as string, r]));

  const expiresAtMs = Date.now() + DOWNLOAD_GRANT_TTL_MS;
  const expiresAt = new Date(expiresAtMs).toISOString();

  const downloads = (urls as string[]).map((url, i) => {
    const id = ids[i];
    if (!id) return { url, error: "Not a Kilroy object URL" };
    const obj = byId.get(id);
    // Same message for "doesn't exist", "slot never uploaded", and "belongs
    // to another project" — don't leak which.
    if (!obj) return { url, error: "Object not found in this project" };

    const grant = signDownloadGrant(projectId, id, expiresAtMs);
    const downloadUrl = `${baseUrl}/${accountSlug}/${projectSlug}/o/${id}?grant=${grant}`;
    const filename = (obj.filename as string | null) ?? null;
    return {
      url,
      id,
      filename,
      mime: obj.mime as string,
      size_bytes: Number(obj.size_bytes),
      sha256: obj.sha256 as string,
      download_url: downloadUrl,
      download_curl: `curl -fsSL -o '${safeLocalName(filename, id)}' '${downloadUrl}'`,
      expires_at: expiresAt,
    };
  });

  return c.json({ downloads }, 200);
});
