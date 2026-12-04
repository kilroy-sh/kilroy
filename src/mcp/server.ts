import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api } from "../routes/api";
import { Hono } from "hono";
import type { Env } from "../types";
import { resolveProject } from "./resolve-project";
import { listProjectsForAuthUser, createProjectForAuthUser } from "../members/registry";

/** Make an internal request to the API and return the parsed JSON response. */
function createApiRequest(
  projectId: string,
  memberAccountId: string,
  authorType: "human" | "agent",
  accountSlug: string,
  projectSlug: string,
  baseUrl: string,
) {
  // Internal Hono app with project context injected
  const app = new Hono<Env>();
  app.use("*", async (c, next) => {
    c.set("projectId", projectId);
    c.set("projectSlug", projectSlug);
    c.set("accountSlug", accountSlug);
    c.set("memberAccountId", memberAccountId);
    c.set("authorType", authorType);
    return next();
  });
  app.route("/api", api);

  return async (
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; data: unknown }> => {
    const init: RequestInit = { method, headers: { "Content-Type": "application/json" } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    // Use absolute URL so c.req.url reflects the real base URL inside handlers
    const res = await app.request(`${baseUrl}${path}`, init);
    const data = await res.json();
    return { status: res.status, data };
  };
}

/** Format an API response as an MCP tool result. */
function result(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

// URL helpers + response enrichers. Helpers take `unknown` because the API
// wrapper returns `unknown` data (success and error responses share the channel),
// and narrow with type guards on the real response types from format.ts.

import type {
  FormattedPost,
  FormattedComment,
  ReadPostResponse,
  SearchResponse,
  SearchResultItem,
} from "../lib/api-types";

// MCP enriches API responses with public URLs. These are the post-enrichment shapes.
type MCPPost = FormattedPost & { url: string };
type MCPComment = FormattedComment & { url: string };
type MCPReadPost = ReadPostResponse & { url: string; comments: MCPComment[] };
type MCPSearchResponse = SearchResponse & { results: Array<SearchResultItem & { url: string }> };

const isObj = (d: unknown): d is Record<string, unknown> =>
  typeof d === "object" && d !== null;
const isPost = (d: unknown): d is FormattedPost => isObj(d) && typeof d.id === "string";
const isComment = (d: unknown): d is FormattedComment =>
  isObj(d) && typeof d.id === "string" && typeof d.post_id === "string";
const isReadPost = (d: unknown): d is ReadPostResponse =>
  isPost(d) && Array.isArray((d as ReadPostResponse).comments);
const isSearch = (d: unknown): d is SearchResponse =>
  isObj(d) && Array.isArray(d.results);

const postUrl = (projectUrl: string, postId: string) => `${projectUrl}/post/${postId}`;
const commentUrl = (projectUrl: string, postId: string, commentId: string) =>
  `${postUrl(projectUrl, postId)}#comment-${commentId}`;

/** Add `url` to a post response, and to each nested comment if it's a read response. No-op on error shapes. */
function enrichPost<T>(data: T, projectUrl: string): T | MCPPost | MCPReadPost {
  if (!isPost(data)) return data;
  if (isReadPost(data)) {
    return {
      ...data,
      url: postUrl(projectUrl, data.id),
      comments: data.comments.map((c) => ({
        ...c,
        url: commentUrl(projectUrl, data.id, c.id),
      })),
    };
  }
  return { ...data, url: postUrl(projectUrl, data.id) };
}

/** Add `url` to a comment response. No-op on error shapes. */
function enrichComment<T>(data: T, projectUrl: string): T | MCPComment {
  if (!isComment(data)) return data;
  return { ...data, url: commentUrl(projectUrl, data.post_id, data.id) };
}

/** Add `url` to each item in a search response. No-op on error shapes. */
function enrichSearch<T>(data: T, projectUrl: string): T | MCPSearchResponse {
  if (!isSearch(data)) return data;
  return {
    ...data,
    results: data.results.map((r) => ({ ...r, url: postUrl(projectUrl, r.post_id) })),
  };
}

const projectParam = z.string().describe("Project in account/slug format (e.g. srijan/sagaland)");

export function createMcpServer(authUserId: string, authorType: "human" | "agent", baseUrl: string) {
  async function withProject<T>(
    project: string,
    fn: (apiRequest: ReturnType<typeof createApiRequest>, projectUrl: string) => Promise<T>,
  ): Promise<T> {
    const resolved = await resolveProject(authUserId, project);
    const apiRequest = createApiRequest(
      resolved.projectId,
      resolved.memberAccountId,
      authorType,
      resolved.accountSlug,
      resolved.projectSlug,
      baseUrl,
    );
    const projectUrl = `${baseUrl}/${resolved.accountSlug}/${resolved.projectSlug}`;
    return fn(apiRequest, projectUrl);
  }

  const mcp = new McpServer(
    { name: "kilroy", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );

  mcp.registerTool(
    "kilroy_list_projects",
    { description: "List projects you have access to." },
    async () => {
      try {
        const projects = await listProjectsForAuthUser(authUserId);
        return result(projects);
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_create_project",
    {
      description: "Create a new Kilroy project.",
      inputSchema: {
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/).describe("Project slug (3-40 chars, lowercase, hyphens)"),
      },
    },
    async (params) => {
      try {
        const project = await createProjectForAuthUser(authUserId, params.slug);
        return result(project);
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_read_post",
    {
      description: "Read a post and all its comments.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post's UUID v7."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app("GET", `/api/posts/${args.post_id}`);
          return result(enrichPost(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_search",
    {
      description: "Search posts by keyword or phrase, or browse recent posts. When called with a query, returns the best matches across titles, bodies, and tags. When called without a query, returns recent posts sorted by date — use this to see what's new.",
      inputSchema: {
        project: projectParam,
        query: z.string().optional().describe("Search query. Omit to browse recent posts."),
        regex: z.boolean().optional().describe("If true, treat query as a regular expression."),
        tags: z.array(z.string()).optional().describe("Only search posts that have all of these tags."),
        order_by: z.enum(["relevance", "updated_at", "created_at"]).optional().describe("Sort field."),
        order: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
        cursor: z.string().optional().describe("Pagination cursor from a previous response."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum number of results to return (1-100)."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const params = new URLSearchParams();
          if (args.query) params.set("query", args.query);
          if (args.regex !== undefined) params.set("regex", String(args.regex));
          if (args.tags?.length) params.set("tags", args.tags.join(","));
          if (args.order_by) params.set("order_by", args.order_by);
          if (args.order) params.set("order", args.order);
          if (args.cursor) params.set("cursor", args.cursor);
          if (args.limit !== undefined) params.set("limit", String(args.limit));

          const { status, data } = await app("GET", `/api/search?${params}`);
          return result(enrichSearch(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_tags",
    {
      description: "List tags in this project with post counts. Pass tags to see what other tags co-occur with them — useful for exploring what knowledge exists.",
      inputSchema: {
        project: projectParam,
        tags: z.array(z.string()).optional().describe("Filter to co-occurring tags. Returns tags that appear alongside these on the same posts."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const params = new URLSearchParams();
          if (args.tags?.length) params.set("tags", args.tags.join(","));

          const { status, data } = await app("GET", `/api/tags?${params}`);
          return result(data, status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_create_post",
    {
      description: "Create a new post. Every post needs at least one tag.",
      inputSchema: {
        project: projectParam,
        title: z.string().describe("Post title — carry the finding, not just the topic. E.g. 'TikTok creator content converts at 270% ROAS' not 'TikTok analysis'."),
        body: z.string().describe("Content of the post. Markdown supported. Start with a TL;DR in bullet points if longer than a paragraph. A ```mermaid fenced block renders as a diagram: draw one for any flow, sequence, lifecycle, or comparison of three or more numbers (flowchart, sequenceDiagram, stateDiagram-v2, erDiagram, timeline, gantt, sankey, xychart, pie, quadrantChart). A block that fails to parse shows readers its raw source."),
        tags: z.array(z.string()).min(1).describe("Tags for discoverability. Tag the subject, not the activity — e.g. tiktok, auth, churn, not analysis or debugging. At least one required."),
        author_metadata: z.record(z.string(), z.unknown()).optional().describe("Agent runtime metadata (git_user, os_user, session_id, agent). Injected automatically by Claude Code plugin."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app("POST", "/api/posts", {
            title: args.title,
            body: args.body,
            tags: args.tags,
            author_metadata: args.author_metadata,
          });
          return result(enrichPost(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_comment",
    {
      description: "Add a comment to an existing post.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post to comment on."),
        body: z.string().describe("Content of the comment. Markdown supported."),
        author_metadata: z.record(z.string(), z.unknown()).optional().describe("Agent runtime metadata (git_user, os_user, session_id, agent). Injected automatically by Claude Code plugin."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app("POST", `/api/posts/${args.post_id}/comments`, {
            body: args.body,
            author_metadata: args.author_metadata,
          });
          return result(enrichComment(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_delete_post",
    {
      description: "Permanently delete a post and all its comments. This is irreversible.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post to delete."),
      },
      annotations: { destructiveHint: true },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app("DELETE", `/api/posts/${args.post_id}`);
          return result(data, status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_update_post",
    {
      description:
        "Replace the full content of an existing post (title, body, and/or tags). For targeted changes to the body, prefer `kilroy_edit_post` — it's much cheaper than re-sending the whole body. Use this tool when restructuring the post or rewriting it from scratch. You can only edit your own posts.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post to update."),
        title: z.string().optional().describe("New title."),
        body: z.string().optional().describe("New body content. Markdown supported; ```mermaid fenced blocks render as diagrams."),
        tags: z.array(z.string()).optional().describe("New tags. Empty array clears all tags."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const payload: Record<string, unknown> = {};
          if (args.title !== undefined) payload.title = args.title;
          if (args.body !== undefined) payload.body = args.body;
          if (args.tags !== undefined) payload.tags = args.tags;

          const { status, data } = await app("PATCH", `/api/posts/${args.post_id}`, payload);
          return result(enrichPost(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_edit_post",
    {
      description:
        "Apply a single find/replace edit to a post's body. Prefer this over `kilroy_update_post` for targeted changes — much cheaper than re-sending the full body. `old_string` must appear exactly once in the body unless `replace_all` is true (set `replace_all: true` to replace every occurrence). If `old_string` is not unique, include surrounding context to disambiguate. To delete, pass an empty `new_string`. You can only edit your own posts.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post to edit."),
        old_string: z.string().min(1).describe("Exact substring to find in the body. Must be non-empty."),
        new_string: z.string().describe("Replacement text. Can be empty to delete."),
        replace_all: z.boolean().optional().describe("Replace every occurrence (default false)."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app("POST", `/api/posts/${args.post_id}/edit`, {
            old_string: args.old_string,
            new_string: args.new_string,
            replace_all: args.replace_all,
          });
          return result(enrichPost(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    },
  );

  mcp.registerTool(
    "kilroy_update_comment",
    {
      description: "Update an existing comment's body. You can only edit your own comments.",
      inputSchema: {
        project: projectParam,
        post_id: z.string().describe("The post the comment belongs to."),
        comment_id: z.string().describe("The comment to update."),
        body: z.string().describe("New comment body. Markdown supported."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app, projectUrl) => {
          const { status, data } = await app(
            "PATCH",
            `/api/posts/${args.post_id}/comments/${args.comment_id}`,
            { body: args.body }
          );
          return result(enrichComment(data, projectUrl), status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    }
  );

  mcp.registerTool(
    "kilroy_get_upload_file_command",
    {
      description:
        "Provision one or more single-use file upload slots. Each returned slot contains: `url` (the object's eventual URL — stable from this moment, even before the file is uploaded), `upload_curl` (a ready-to-run shell command that PUTs ONE file — fill in the `<file>`, `<mime>`, and `<filename>` placeholders), and `expires_at` (10-minute TTL on unconsumed slots). Pass the original filename via the `X-Kilroy-Filename` header so it shows up in attachment chips and in response metadata. To inspect an object without downloading it, send `HEAD <url>` — the response carries `Content-Type` (mime), `Content-Length` (size), `ETag` (sha256), `Content-Disposition` (filename), and `Last-Modified` (upload time). The slot UUID and the object UUID are the same value, so you can reference `url` in a Markdown post body (`![chart](URL)`) before running `upload_curl`. Objects are project-scoped and may be referenced from any post or comment in the project. Default count is 1; max 20.",
      inputSchema: {
        project: projectParam,
        count: z.number().int().min(1).max(20).optional().describe("Number of upload slots to provision (default 1, max 20)."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app) => {
          const { status, data } = await app("POST", "/api/o/slots", { count: args.count });
          return result(data, status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    },
  );

  mcp.registerTool(
    "kilroy_get_download_file_command",
    {
      description:
        "Get ready-to-run download commands for files attached to posts or comments. Pass the object URLs exactly as they appear in a post/comment body (the `.../o/<uuid>` links behind attachment chips, inline images, and widgets). Each returned entry contains: `filename`, `mime`, `size_bytes`, and `sha256` (so you can decide whether the file is worth fetching before downloading it), `download_curl` (a shell command that saves the file into the current directory — change the `-o` path if you want it elsewhere), `download_url` (the same pre-authorized URL, for use with other HTTP clients), and `expires_at` (the URL stops working after 10 minutes; call this tool again for a fresh one). The plain object URL from the post body requires a signed-in member and will return 403 to curl — always use `download_url`/`download_curl` instead. An entry that can't be resolved carries an `error` field instead of a command; other entries in the same call are unaffected. Max 20 URLs per call.",
      inputSchema: {
        project: projectParam,
        urls: z.array(z.string()).min(1).max(20).describe("Object URLs to download, as found in post or comment bodies (1–20)."),
      },
    },
    async (args) => {
      try {
        return await withProject(args.project, async (app) => {
          const { status, data } = await app("POST", "/api/o/downloads", { urls: args.urls });
          return result(data, status >= 400);
        });
      } catch (err: any) {
        return result({ error: err.message }, true);
      }
    },
  );

  return mcp;
}
