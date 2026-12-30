/**
 * The pages tools, driven through a real MCP client with only the network
 * faked. Response bodies follow the documented /pages contract; they are not
 * copied from a live response, because the routes were not deployed when this
 * was written.
 */
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { LinkPilot, API_KEY_PREFIX, DEFAULT_BASE_URL } from "@uselinkpilot/sdk";
import { createServer } from "../src/server.js";
import { createPagesClient } from "../src/pages.js";

const KEY = `${API_KEY_PREFIX}0123456789abcdef0123456789abcdef`;

const PAGE = {
  id: "pg_1",
  slug: "abc",
  url: "https://shrd.link/abc",
  title: "Trip plan",
  markdown: "# Trip\n\nPack **light**.",
  status: "active",
  state: "live",
  expires_at: "2027-01-06T00:00:00Z",
  view_count: 1,
  last_viewed_at: null,
  scan_status: "clean",
  created_at: "2026-12-30T00:00:00Z",
  updated_at: "2026-12-30T00:00:00Z",
};

interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

async function harness(reply: Reply, baseUrl?: string) {
  const calls: Array<{ url: string; method: string; headers: Headers; body?: unknown }> = [];
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const status = reply.status ?? 200;
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body ?? {});
    return new Response(status === 204 ? null : text, { status, headers: reply.headers ?? {} });
  }) as unknown as typeof globalThis.fetch;

  const options = { apiKey: KEY, fetch, ...(baseUrl ? { baseUrl } : {}) };
  const server = createServer(new LinkPilot(options), createPagesClient(options));
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  async function call(name: string, args: Record<string, unknown> = {}) {
    const res = (await client.callTool({ name, arguments: args })) as {
      content: Array<{ text?: string }>;
      isError?: boolean;
    };
    return { isError: res.isError === true, text: res.content.map((c) => c.text ?? "").join("\n") };
  }
  return { calls, client, call };
}

describe("page tools: what the model is told", () => {
  it("says a page is not private and points secrets elsewhere", async () => {
    const { client } = await harness({});
    const tool = (await client.listTools()).tools.find((t) => t.name === "create_page");
    expect(tool?.description).toMatch(/not private/i);
    expect(tool?.description).toContain("create_secret_link");
    expect(tool?.description).toMatch(/raw html and scripts are not rendered/i);
    expect(tool?.description).toMatch(/https address/i);
  });

  it("annotates reads as read-only and overwrites and deletes as destructive", async () => {
    const { client } = await harness({});
    const by = new Map((await client.listTools()).tools.map((t) => [t.name, t.annotations]));
    expect(by.get("list_pages")?.readOnlyHint).toBe(true);
    expect(by.get("get_page")?.readOnlyHint).toBe(true);
    expect(by.get("create_page")?.destructiveHint).toBe(false);
    expect(by.get("update_page")?.destructiveHint).toBe(true);
    expect(by.get("delete_page")?.destructiveHint).toBe(true);
  });

  it("does not advertise page tools when no pages client is given", async () => {
    const server = createServer(new LinkPilot({ apiKey: KEY }));
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("create_short_link");
    expect(names.filter((n) => /page/.test(n))).toEqual([]);
  });
});

describe("page tools: happy paths", () => {
  it("creates a page and returns its URL", async () => {
    const { calls, call } = await harness({ status: 201, body: PAGE });
    const res = await call("create_page", {
      title: PAGE.title,
      markdown: PAGE.markdown,
      expires_in_days: 7,
    });
    expect(calls[0]).toMatchObject({
      url: `${DEFAULT_BASE_URL}/pages`,
      method: "POST",
      body: { title: PAGE.title, markdown: PAGE.markdown, expires_in_days: 7 },
    });
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(calls[0]?.headers.get("user-agent")).toBe("@uselinkpilot/mcp");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(res.isError).toBe(false);
    expect(res.text).toContain(PAGE.url);
    expect(res.text).toContain(PAGE.expires_at);
  });

  it("sends no expiry field when none was given, so the plan's maximum applies", async () => {
    const { calls, call } = await harness({ status: 201, body: PAGE });
    await call("create_page", { title: "a", markdown: "b" });
    expect(calls[0]?.body).toEqual({ title: "a", markdown: "b" });
  });

  it("lists pages with paging, honoring a custom base URL", async () => {
    const { markdown: _markdown, ...summary } = PAGE;
    const { calls, call } = await harness(
      { body: { data: [{ ...summary, expires_at: null, scan_status: "pending" }], next_cursor: "c2" } },
      "https://api.example.test/v1/",
    );
    const { text } = await call("list_pages", { cursor: "c1" });
    expect(calls[0]?.url).toBe("https://api.example.test/v1/pages?limit=20&cursor=c1");
    expect(text).toContain("https://shrd.link/abc  Trip plan");
    expect(text).toContain("1 view |");
    expect(text).toContain("no expiry");
    expect(text).toContain("link check pending");
    expect(text).toContain("Next cursor: c2");
  });

  it("says so plainly when there is nothing to list", async () => {
    const { call } = await harness({ body: { data: [], next_cursor: null } });
    expect((await call("list_pages")).text).toBe("No pages to show.");
  });

  it("gets a page with its Markdown, escaping the id", async () => {
    const { calls, call } = await harness({ body: PAGE });
    const { text } = await call("get_page", { id: "a/b" });
    expect(calls[0]).toMatchObject({ url: `${DEFAULT_BASE_URL}/pages/a%2Fb`, method: "GET" });
    expect(text).toContain(PAGE.markdown);
  });

  it("updates only the fields sent, and passes null through to clear an expiry", async () => {
    const { calls, call } = await harness({ body: { ...PAGE, status: "paused", state: "paused" } });
    const res = await call("update_page", { id: "pg_1", status: "paused", expires_at: null });
    expect(calls[0]).toMatchObject({ url: `${DEFAULT_BASE_URL}/pages/pg_1`, method: "PATCH" });
    expect(calls[0]?.body).toEqual({ status: "paused", expires_at: null });
    expect(res.text).toContain("state paused");
  });

  it("deletes by id", async () => {
    const { calls, call } = await harness({ status: 204 });
    const res = await call("delete_page", { id: "pg_1" });
    expect(calls[0]).toMatchObject({ url: `${DEFAULT_BASE_URL}/pages/pg_1`, method: "DELETE" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("deleted");
  });
});

describe("page tools: bad input never reaches the network", () => {
  const ok = { title: "t", markdown: "m" };
  it.each([
    ["create_page", { ...ok, title: "" }],
    ["create_page", { ...ok, title: "x".repeat(201) }],
    ["create_page", { ...ok, markdown: "" }],
    ["create_page", { ...ok, markdown: "x".repeat(100_001) }],
    ["create_page", { ...ok, expires_in_days: 0 }],
    ["create_page", { ...ok, expires_in_days: 1.5 }],
    ["create_page", { ...ok, expires_at: "next week" }],
    ["create_page", { ...ok, expires_in_days: 1, expires_at: "2027-01-06T00:00:00Z" }],
    ["list_pages", { limit: 101 }],
    ["get_page", { id: "" }],
    ["update_page", { id: "pg_1" }],
    ["update_page", { id: "pg_1", status: "live" }],
    ["delete_page", {}],
  ])("%s rejects case %#", async (name, args) => {
    const { calls, call } = await harness({ body: PAGE });
    expect((await call(name, args)).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("page tools: API errors read the same as SDK errors", () => {
  const create = { title: "t", markdown: "m" };

  // whoami goes through the SDK and get_page through our helper. The same
  // response must produce the same words, or the two have drifted apart.
  it.each<[string, Reply]>([
    ["auth", { status: 401, body: { error: { code: "unauthorized", message: "Bad key." } } }],
    ["plan", { status: 402, body: { error: { code: "plan_limit", message: "Full.", upgrade_url: "https://uselinkpilot.com/pricing" } } }],
    ["rate", { status: 429, body: { error: { code: "rate_limited", message: "Slow." } }, headers: { "Retry-After": "42" } }],
    ["disabled", { status: 503, body: { error: { code: "disabled" } } }],
    ["unknown code", { status: 422, body: { error: { code: "brand_new", message: "No." } } }],
    ["html", { status: 502, body: "<html>Bad Gateway</html>" }],
    ["empty", { status: 500, body: "" }],
  ])("%s", async (_name, reply) => {
    const { call } = await harness(reply);
    const viaHelper = await call("get_page", { id: "pg_1" });
    const viaSdk = await call("whoami");
    expect(viaHelper.isError).toBe(true);
    expect(viaHelper.text).toBe(viaSdk.text);
    expect(viaHelper.text).not.toContain("<html>");
    expect(viaHelper.text).not.toContain(KEY);
  });

  it("passes on why an unsafe link was refused", async () => {
    const message = "A link on this page was flagged as unsafe.";
    const { call } = await harness({
      status: 400,
      body: { error: { code: "invalid_request", message } },
    });
    const res = await call("create_page", create);
    expect(res.isError).toBe(true);
    expect(res.text).toContain(message);
  });
});
