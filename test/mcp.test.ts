import { describe, it, expect, beforeEach } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createMcpServer } from "../src/mcp/server";
import { resetDb } from "./helpers";

const TEST_PROJECT = "test-account/test-workspace";

let client: Client;

async function setupMcp() {
  await resetDb();

  const mcp = createMcpServer("test-user-id", "agent", "http://localhost:3000");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await mcp.connect(serverTransport);

  client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  return { data: JSON.parse(text), isError: result.isError };
}

// ─── Tool Registration ─────────────────────────────────────────

describe("MCP tool registration", () => {
  beforeEach(setupMcp);

  it("registers all 13 tools", async () => {
    const result = await client.listTools();
    const names = result.tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "kilroy_comment",
      "kilroy_create_post",
      "kilroy_create_project",
      "kilroy_delete_post",
      "kilroy_edit_post",
      "kilroy_get_download_file_command",
      "kilroy_get_upload_file_command",
      "kilroy_list_projects",
      "kilroy_read_post",
      "kilroy_search",
      "kilroy_tags",
      "kilroy_update_comment",
      "kilroy_update_post",
    ]);
  });

  it("each tool has a description", async () => {
    const result = await client.listTools();
    for (const tool of result.tools) {
      expect(tool.description).toBeTruthy();
    }
  });
});

// ─── kilroy_create_post ────────────────────────────────────────

describe("kilroy_create_post", () => {
  beforeEach(setupMcp);

  it("creates a post and returns it", async () => {
    const { data } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "OAuth gotcha",
      body: "Redirect URI must match exactly.",
      tags: ["oauth", "gotcha"],
    });

    expect(data.id).toMatch(/^[0-9a-f-]+$/);
    expect(data.title).toBe("OAuth gotcha");
    expect(data.tags).toEqual(["oauth", "gotcha"]);
  });

  it("returns error for missing fields", async () => {
    const { data, isError } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "missing body",
      body: "",
      tags: ["test"],
    });
    expect(isError).toBe(true);
    expect(data.code).toBe("INVALID_INPUT");
  });
});

// ─── kilroy_read_post ──────────────────────────────────────────

describe("kilroy_read_post", () => {
  beforeEach(setupMcp);

  it("reads a post with comments", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Test",
      body: "Test body",
      tags: ["test"],
    });

    await callTool("kilroy_comment", {
      project: TEST_PROJECT,
      post_id: post.id,
      body: "Great find!",
    });

    const { data } = await callTool("kilroy_read_post", { project: TEST_PROJECT, post_id: post.id });

    expect(data.title).toBe("Test");
    expect(data.body).toBe("Test body");
    expect(data.comments).toHaveLength(1);
    // Author is now an object with account_id, type, metadata
    expect(data.comments[0].author.account_id).toBeDefined();
    // Contributors are now objects with account_id, slug, display_name
    const { testAccountId: accountId } = await import("./helpers");
    expect(data.contributors.some((c: any) => c.account_id === accountId)).toBe(true);
  });

  it("returns error for non-existent post", async () => {
    const { data, isError } = await callTool("kilroy_read_post", {
      project: TEST_PROJECT,
      post_id: "nonexistent",
    });
    expect(isError).toBe(true);
    expect(data.error).toBe("Post not found");
  });
});

// ─── kilroy_search ──────────────────────────────────────────────

describe("kilroy_search", () => {
  beforeEach(setupMcp);

  it("finds posts by content", async () => {
    await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Race condition in auth",
      body: "Found a race condition in token refresh",
      tags: ["auth"],
    });

    const { data } = await callTool("kilroy_search", { project: TEST_PROJECT, query: "race condition" });

    expect(data.results).toHaveLength(1);
    expect(data.results[0].title).toBe("Race condition in auth");
  });
});

// ─── kilroy_comment ──────────────────────────────────────────────

describe("kilroy_comment", () => {
  beforeEach(setupMcp);

  it("adds a comment to a post", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Test",
      body: "Content",
      tags: ["test"],
    });

    const { data } = await callTool("kilroy_comment", {
      project: TEST_PROJECT,
      post_id: post.id,
      body: "Great find!",
    });

    expect(data.id).toMatch(/^[0-9a-f-]+$/);
    expect(data.post_id).toBe(post.id);
    // Author is now an object
    const { testAccountId: accountId } = await import("./helpers");
    expect(data.author.account_id).toBe(accountId);
  });

  it("returns error for non-existent post", async () => {
    const { data, isError } = await callTool("kilroy_comment", {
      project: TEST_PROJECT,
      post_id: "nonexistent",
      body: "test",
    });
    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND");
  });
});

// ─── kilroy_update_post ───────────────────────────────────────

describe("kilroy_update_post", () => {
  beforeEach(setupMcp);

  it("updates a post's body", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Original",
      body: "Original body",
      tags: ["test"],
    });

    const { data } = await callTool("kilroy_update_post", {
      project: TEST_PROJECT,
      post_id: post.id,
      body: "Updated body with src/new/path.ts",
    });

    expect(data.id).toBe(post.id);
  });

  // Skipped: all MCP calls use the same member account, so author mismatch cannot occur
  it.skip("rejects when author does not match", async () => {});

  it("returns error for non-existent post", async () => {
    const { data, isError } = await callTool("kilroy_update_post", {
      project: TEST_PROJECT,
      post_id: "nonexistent",
      title: "test",
    });
    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND");
  });
});

// ─── kilroy_update_comment ────────────────────────────────────

describe("kilroy_update_comment", () => {
  beforeEach(setupMcp);

  it("updates a comment's body", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Test",
      body: "Content",
      tags: ["test"],
    });

    const { data: comment } = await callTool("kilroy_comment", {
      project: TEST_PROJECT,
      post_id: post.id,
      body: "Original comment",
    });

    const { data } = await callTool("kilroy_update_comment", {
      project: TEST_PROJECT,
      post_id: post.id,
      comment_id: comment.id,
      body: "Updated comment",
    });

    expect(data.body).toBe("Updated comment");
    expect(data.id).toBe(comment.id);
  });

  // Skipped: all MCP calls use the same member account, so author mismatch cannot occur
  it.skip("rejects when author does not match", async () => {});

  it("returns error for non-existent comment", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Test",
      body: "Content",
      tags: ["test"],
    });

    const { data, isError } = await callTool("kilroy_update_comment", {
      project: TEST_PROJECT,
      post_id: post.id,
      comment_id: "nonexistent",
      body: "test",
    });

    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND");
  });
});

// ─── kilroy_delete_post ──────────────────────────────────────────

describe("kilroy_delete_post", () => {
  beforeEach(setupMcp);

  it("deletes a post", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Test",
      body: "Content",
      tags: ["test"],
    });

    const { data } = await callTool("kilroy_delete_post", { project: TEST_PROJECT, post_id: post.id });

    expect(data.deleted).toBe(true);
    expect(data.post_id).toBe(post.id);

    // Verify it's gone
    const { isError } = await callTool("kilroy_read_post", { project: TEST_PROJECT, post_id: post.id });
    expect(isError).toBe(true);
  });

  it("returns error for non-existent post", async () => {
    const { data, isError } = await callTool("kilroy_delete_post", {
      project: TEST_PROJECT,
      post_id: "nonexistent",
    });
    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND");
  });
});

// ─── kilroy_get_upload_file_command ──────────────────────────

describe("kilroy_get_upload_file_command", () => {
  beforeEach(setupMcp);

  it("returns curl that includes X-Kilroy-Filename placeholder", async () => {
    const { data } = await callTool("kilroy_get_upload_file_command", {
      project: TEST_PROJECT,
    });

    expect(data.slots).toHaveLength(1);
    expect(data.slots[0].upload_curl).toContain("X-Kilroy-Filename: <filename>");
  });
});

// ─── kilroy_get_download_file_command ────────────────────────

describe("kilroy_get_download_file_command", () => {
  beforeEach(setupMcp);

  it("returns a download curl for an uploaded object", async () => {
    const { data: up } = await callTool("kilroy_get_upload_file_command", { project: TEST_PROJECT });
    const slot = up.slots[0];
    // Register the object directly — the upload route isn't mounted in this harness.
    const { client: db } = await import("../src/db");
    const { testProjectId } = await import("./helpers");
    await db.unsafe(
      `INSERT INTO objects (id, project_id, mime, size_bytes, sha256, storage_backend, storage_key, filename)
       VALUES ($1, $2, 'text/csv', '42', 'abc', 'postgres', $1, 'data.csv')`,
      [slot.id, testProjectId],
    );

    const { data, isError } = await callTool("kilroy_get_download_file_command", {
      project: TEST_PROJECT,
      urls: [slot.url, "https://example.com/nope"],
    });

    expect(isError).toBeFalsy();
    expect(data.downloads).toHaveLength(2);
    expect(data.downloads[0].filename).toBe("data.csv");
    expect(data.downloads[0].size_bytes).toBe(42);
    expect(data.downloads[0].download_curl).toContain(`${slot.url}?grant=`);
    expect(data.downloads[0].download_curl).toContain("-o 'data.csv'");
    expect(data.downloads[1].error).toBeTruthy();
  });
});

// ─── url injection ────────────────────────────────────────────

describe("MCP responses include url", () => {
  beforeEach(setupMcp);

  const expectedPostUrl = (id: string) => `http://localhost:3000/test-account/test-workspace/post/${id}`;

  it("kilroy_read_post returns url on the post and on each comment", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "T", body: "B", tags: ["test"],
    });
    const { data: comment } = await callTool("kilroy_comment", {
      project: TEST_PROJECT, post_id: post.id, body: "C",
    });

    const { data } = await callTool("kilroy_read_post", { project: TEST_PROJECT, post_id: post.id });

    expect(data.url).toBe(expectedPostUrl(post.id));
    expect(data.comments[0].url).toBe(`${expectedPostUrl(post.id)}#comment-${comment.id}`);
  });

  it("kilroy_search returns url on each result", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Findable", body: "needle in haystack", tags: ["test"],
    });

    const { data } = await callTool("kilroy_search", { project: TEST_PROJECT, query: "needle" });

    expect(data.results.length).toBeGreaterThan(0);
    expect(data.results[0].url).toBe(expectedPostUrl(post.id));
  });

  it("kilroy_search browse mode returns url on each result", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Recent", body: "B", tags: ["test"],
    });

    const { data } = await callTool("kilroy_search", { project: TEST_PROJECT });

    expect(data.results[0].url).toBe(expectedPostUrl(post.id));
  });

  it("kilroy_update_comment returns url with comment fragment", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT, title: "T", body: "B", tags: ["test"],
    });
    const { data: comment } = await callTool("kilroy_comment", {
      project: TEST_PROJECT, post_id: post.id, body: "orig",
    });

    const { data } = await callTool("kilroy_update_comment", {
      project: TEST_PROJECT, post_id: post.id, comment_id: comment.id, body: "new",
    });

    expect(data.url).toBe(`${expectedPostUrl(post.id)}#comment-${comment.id}`);
  });
});

// ─── kilroy_edit_post ─────────────────────────────────────────

describe("kilroy_edit_post", () => {
  beforeEach(setupMcp);

  it("applies a find/replace and returns the updated post", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Edit me",
      body: "The quick brown fox jumps.",
      tags: ["test"],
    });

    const { data, isError } = await callTool("kilroy_edit_post", {
      project: TEST_PROJECT,
      post_id: post.id,
      old_string: "brown fox",
      new_string: "red panda",
    });

    expect(isError).toBeFalsy();
    expect(data.id).toBe(post.id);
    expect(data.url).toContain(`/post/${post.id}`);

    const { data: reread } = await callTool("kilroy_read_post", {
      project: TEST_PROJECT,
      post_id: post.id,
    });
    expect(reread.body).toBe("The quick red panda jumps.");
  });

  it("returns error when old_string is not found", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Edit me",
      body: "hello world",
      tags: ["test"],
    });

    const { data, isError } = await callTool("kilroy_edit_post", {
      project: TEST_PROJECT,
      post_id: post.id,
      old_string: "goodbye",
      new_string: "hi",
    });

    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND_IN_BODY");
  });

  it("returns error when old_string is ambiguous and replace_all is false", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Edit me",
      body: "foo bar foo baz foo",
      tags: ["test"],
    });

    const { data, isError } = await callTool("kilroy_edit_post", {
      project: TEST_PROJECT,
      post_id: post.id,
      old_string: "foo",
      new_string: "qux",
    });

    expect(isError).toBe(true);
    expect(data.code).toBe("AMBIGUOUS_MATCH");
  });

  it("replaces all when replace_all is true", async () => {
    const { data: post } = await callTool("kilroy_create_post", {
      project: TEST_PROJECT,
      title: "Edit me",
      body: "foo bar foo baz foo",
      tags: ["test"],
    });

    const { data, isError } = await callTool("kilroy_edit_post", {
      project: TEST_PROJECT,
      post_id: post.id,
      old_string: "foo",
      new_string: "qux",
      replace_all: true,
    });

    expect(isError).toBeFalsy();
    const { data: reread } = await callTool("kilroy_read_post", {
      project: TEST_PROJECT,
      post_id: post.id,
    });
    expect(reread.body).toBe("qux bar qux baz qux");
  });

  it("returns error for non-existent post", async () => {
    const { data, isError } = await callTool("kilroy_edit_post", {
      project: TEST_PROJECT,
      post_id: "nonexistent",
      old_string: "a",
      new_string: "b",
    });

    expect(isError).toBe(true);
    expect(data.code).toBe("NOT_FOUND");
  });
});
