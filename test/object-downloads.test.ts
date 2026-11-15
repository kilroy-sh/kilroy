import { describe, it, expect, beforeEach } from "bun:test";
import { Hono } from "hono";
import { resetDb, testProjectId, testAccountId, createTestApp } from "./helpers";
import { objectsRouter } from "../src/routes/objects";
import { client } from "../src/db";
import { uuidv7 } from "../src/lib/uuid";
import { signDownloadGrant, verifyDownloadGrant } from "../src/lib/download-grant";
import type { Env } from "../src/types";

const BASE = "http://localhost/test-account/test-workspace";

// Object routes as the real server mounts them; `member: false` = anonymous
// (what a bare `curl` looks like).
function objectsApp(member: boolean) {
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("projectId", testProjectId);
    c.set("projectSlug", "test-workspace");
    c.set("accountSlug", "test-account");
    if (member) {
      c.set("memberAccountId", testAccountId);
      c.set("authorType", "agent" as const);
    }
    await next();
  });
  app.route("/o", objectsRouter);
  return app;
}

async function uploadObject(filename?: string, body = "hello world") {
  const id = uuidv7();
  await client.unsafe(
    `INSERT INTO object_upload_slots (id, project_id, created_by_account_id, expires_at)
     VALUES ($1, $2, $3, now() + interval '10 minutes')`,
    [id, testProjectId, testAccountId],
  );
  const headers: Record<string, string> = { "Content-Type": "text/plain" };
  if (filename) headers["X-Kilroy-Filename"] = filename;
  const res = await objectsApp(true).request(`/o/upload/${id}`, { method: "PUT", headers, body });
  expect(res.status).toBe(201);
  return id;
}

async function requestDownloads(urls: unknown) {
  return createTestApp().request("/api/o/downloads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ urls }),
  });
}

/** Path + query of a download_url, for app.request(). */
function pathOf(downloadUrl: string) {
  const u = new URL(downloadUrl);
  return u.pathname.replace("/test-account/test-workspace", "") + u.search;
}

describe("POST /api/o/downloads", () => {
  beforeEach(resetDb);

  it("returns metadata and a curl command whose URL works without credentials", async () => {
    const id = await uploadObject("report.csv");
    const res = await requestDownloads([`${BASE}/o/${id}`]);
    expect(res.status).toBe(200);

    const { downloads } = (await res.json()) as any;
    expect(downloads).toHaveLength(1);
    const d = downloads[0];
    expect(d.id).toBe(id);
    expect(d.filename).toBe("report.csv");
    expect(d.mime).toBe("text/plain");
    expect(d.size_bytes).toBe(11);
    expect(d.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(d.download_url).toContain(`/test-account/test-workspace/o/${id}?grant=`);
    expect(d.download_curl).toBe(`curl -fsSL -o 'report.csv' '${d.download_url}'`);
    expect(new Date(d.expires_at).getTime()).toBeGreaterThan(Date.now());

    const anon = objectsApp(false);
    const got = await anon.request(pathOf(d.download_url));
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello world");
    expect(got.headers.get("Cache-Control")).toBe("private, no-store");

    const head = await anon.request(pathOf(d.download_url), { method: "HEAD" });
    expect(head.status).toBe(200);
  });

  it("accepts a bare object id and URLs with a query or fragment", async () => {
    const id = await uploadObject();
    const res = await requestDownloads([id, `${BASE}/o/${id}?x=1`, `${BASE}/o/${id}#frag`]);
    const { downloads } = (await res.json()) as any;
    expect(downloads.map((d: any) => d.id)).toEqual([id, id, id]);
    // No stored filename → local name falls back to the object id.
    expect(downloads[0].download_curl).toContain(`-o '${id}'`);
  });

  it("reports per-entry errors without failing the rest", async () => {
    const id = await uploadObject();
    const res = await requestDownloads([
      "https://example.com/not-an-object",
      `${BASE}/o/${uuidv7()}`,
      `${BASE}/o/${id}`,
    ]);
    expect(res.status).toBe(200);
    const { downloads } = (await res.json()) as any;
    expect(downloads[0].error).toBe("Not a Kilroy object URL");
    expect(downloads[0].download_curl).toBeUndefined();
    expect(downloads[1].error).toBe("Object not found in this project");
    expect(downloads[2].download_curl).toBeDefined();
  });

  it("does not issue grants for objects in another project", async () => {
    const otherProject = uuidv7();
    await client.unsafe(
      `INSERT INTO projects (id, slug, account_id, invite_token) VALUES ($1, 'other', $2, 'tok-other')`,
      [otherProject, testAccountId],
    );
    const id = uuidv7();
    await client.unsafe(
      `INSERT INTO objects (id, project_id, mime, size_bytes, sha256, storage_backend, storage_key)
       VALUES ($1, $2, 'text/plain', '1', 'x', 'postgres', $1)`,
      [id, otherProject],
    );
    const { downloads } = (await (await requestDownloads([`${BASE}/o/${id}`])).json()) as any;
    expect(downloads[0].error).toBe("Object not found in this project");
  });

  it("keeps uploader-controlled filenames from escaping the shell quoting", async () => {
    const id = await uploadObject("../it's $(rm -rf ~) `x`;.csv");
    const { downloads } = (await (await requestDownloads([id])).json()) as any;
    const d = downloads[0];
    expect(d.filename).toBe("../it's $(rm -rf ~) `x`;.csv"); // metadata is verbatim
    const m = /^curl -fsSL -o '([^']*)' '([^']*)'$/.exec(d.download_curl);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/);
    expect(m![2]).toBe(d.download_url);
  });

  it("rejects missing, empty, oversized, or non-string urls", async () => {
    expect((await requestDownloads(undefined)).status).toBe(400);
    expect((await requestDownloads([])).status).toBe(400);
    expect((await requestDownloads(Array(21).fill("x"))).status).toBe(400);
    expect((await requestDownloads([1])).status).toBe(400);
  });
});

describe("GET /o/:id with a download grant", () => {
  beforeEach(resetDb);

  it("rejects tampered, expired, and mis-scoped grants", async () => {
    const id = await uploadObject();
    const other = await uploadObject();
    const anon = objectsApp(false);
    const future = Date.now() + 60_000;

    const good = signDownloadGrant(testProjectId, id, future);
    expect((await anon.request(`/o/${id}?grant=${good}`)).status).toBe(200);

    // Grant for one object does not open another.
    expect((await anon.request(`/o/${other}?grant=${good}`)).status).toBe(403);
    // Extending the expiry invalidates the signature.
    const [, sig] = good.split(".");
    expect((await anon.request(`/o/${id}?grant=${future + 60_000}.${sig}`)).status).toBe(403);
    // Expired.
    const expired = signDownloadGrant(testProjectId, id, Date.now() - 1);
    expect((await anon.request(`/o/${id}?grant=${expired}`)).status).toBe(403);
    // Grant signed for another project.
    const foreign = signDownloadGrant(uuidv7(), id, future);
    expect((await anon.request(`/o/${id}?grant=${foreign}`)).status).toBe(403);
    // Garbage / absent.
    expect((await anon.request(`/o/${id}?grant=nope`)).status).toBe(403);
    expect((await anon.request(`/o/${id}`)).status).toBe(403);
  });

  it("verifyDownloadGrant honours the expiry boundary", () => {
    const g = signDownloadGrant("p", "o", 1000);
    expect(verifyDownloadGrant(g, "p", "o", 999)).toBe(true);
    expect(verifyDownloadGrant(g, "p", "o", 1000)).toBe(false);
  });

  it("leaves member responses cacheable", async () => {
    const id = await uploadObject();
    const res = await objectsApp(true).request(`/o/${id}`);
    expect(res.headers.get("Cache-Control")).toContain("immutable");
  });
});
