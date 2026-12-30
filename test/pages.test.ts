/**
 * The pages tools, driven through a real MCP client with only the network
 * faked. Response bodies follow the documented /pages contract; they are not
 * copied from a live response, because the routes were not deployed when this
 * was written.
 */
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, it, expect } from "vitest";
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
  domain: null,
  has_passphrase: false,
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
    ["create_page", { ...ok, passphrase: "abc" }],
    ["create_page", { ...ok, passphrase: "x".repeat(129) }],
    ["create_page", { ...ok, passphrase: null }],
    ["create_page", { ...ok, domain: "https://docs.example.com" }],
    ["create_page", { ...ok, domain: "" }],
    ["update_page", { id: "pg_1", passphrase: "abc" }],
    ["update_page", { id: "pg_1", domain: "docs.example.com/x" }],
    ["get_page_analytics", {}],
    ["get_page_analytics", { id: "pg_1", days: 0 }],
    ["get_page_analytics", { id: "pg_1", days: 366 }],
    ["get_page_analytics", { id: "pg_1", days: 1.5 }],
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

describe("page tools: custom domains and passphrases", () => {
  const PASS = "correct-horse-battery";
  const LOCKED = {
    ...PAGE,
    url: "https://docs.example.com/abc",
    domain: "docs.example.com",
    has_passphrase: true,
  };

  it("sends both on create, reports both, and never repeats the passphrase", async () => {
    const { calls, call } = await harness({ status: 201, body: LOCKED });
    const res = await call("create_page", {
      title: "t",
      markdown: "m",
      domain: "docs.example.com",
      passphrase: PASS,
    });
    expect(calls[0]?.body).toEqual({
      title: "t",
      markdown: "m",
      domain: "docs.example.com",
      passphrase: PASS,
    });
    expect(res.text).toContain(LOCKED.url);
    expect(res.text).toContain("domain docs.example.com");
    expect(res.text).toContain("passphrase required");
    expect(res.text).toMatch(/different channel/i);
    expect(res.text).not.toMatch(/anyone with the link/i);
    expect(res.text).not.toContain(PASS);
  });

  it("warns when the API does not confirm the passphrase", async () => {
    const { call } = await harness({ status: 201, body: PAGE });
    const { text } = await call("create_page", { title: "t", markdown: "m", passphrase: PASS });
    expect(text).toMatch(/did not confirm the passphrase/i);
    expect(text).not.toContain(PASS);
  });

  it("sets both on update", async () => {
    const { calls, call } = await harness({ body: LOCKED });
    const res = await call("update_page", {
      id: "pg_1",
      domain: "docs.example.com",
      passphrase: PASS,
    });
    expect(calls[0]?.body).toEqual({ domain: "docs.example.com", passphrase: PASS });
    expect(res.text).toContain("passphrase required");
    expect(res.text).not.toContain(PASS);
  });

  it("passes null through on update to detach and remove", async () => {
    const { calls, call } = await harness({ body: PAGE });
    const res = await call("update_page", { id: "pg_1", domain: null, passphrase: null });
    expect(calls[0]?.body).toEqual({ domain: null, passphrase: null });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/anyone with the link can read it/i);
    expect(res.text).not.toContain("WARNING");
  });

  it("shows both in get_page and list_pages", async () => {
    const one = await harness({ body: LOCKED });
    const got = (await one.call("get_page", { id: "pg_1" })).text;
    const many = await harness({ body: { data: [LOCKED], next_cursor: null } });
    for (const text of [got, (await many.call("list_pages")).text]) {
      expect(text).toContain("domain docs.example.com");
      expect(text).toContain("passphrase required");
    }
  });

  it("does not repeat a rejected passphrase", async () => {
    const { calls, call } = await harness({ body: PAGE });
    const long = "secretish".repeat(20);
    const res = await call("create_page", { title: "t", markdown: "m", passphrase: long });
    expect(res.isError).toBe(true);
    expect(res.text).not.toContain("secretish");
    expect(calls).toHaveLength(0);
  });
});

describe("get_page_analytics", () => {
  const STATS = {
    page_id: "pg_1",
    days: 30,
    history_days: null,
    since: "2026-12-01T00:00:00+00:00",
    total_views: 42,
    unique_visitors: 30,
    daily: [
      { date: "2026-12-01", views: 3, visitors: 2 },
      { date: "2026-12-02", views: 39, visitors: 28 },
    ],
    countries: [{ name: "US", views: 40 }, { name: "unknown", views: 2 }],
    referrers: [{ name: "direct", views: 42 }],
    devices: [{ name: "mobile", views: 42 }],
    browsers: [{ name: "Safari", views: 42 }],
    operating_systems: [],
  };

  it("defaults to 30 days and returns a summary plus the raw JSON", async () => {
    const { calls, client, call } = await harness({ body: STATS });
    const { isError, text } = await call("get_page_analytics", { id: "a/b" });
    expect(calls[0]).toMatchObject({
      url: `${DEFAULT_BASE_URL}/pages/a%2Fb/analytics?days=30`,
      method: "GET",
    });
    expect(isError).toBe(false);
    expect(text).toContain("Views: 42");
    expect(text).toContain("Unique visitors: 30");
    expect(text).toContain("Busiest day: 2026-12-02, 39 views");
    expect(text).toContain("Countries: US 40, unknown 2");
    expect(text).toContain("Operating systems: none");
    expect(text).not.toContain("were requested");
    expect(JSON.parse(text.split("Raw JSON:\n")[1] ?? "")).toEqual(STATS);
    const tool = (await client.listTools()).tools.find((t) => t.name === "get_page_analytics");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  it("says when the plan shortened the window, and copes with no views", async () => {
    const { calls, call } = await harness({
      body: {
        ...STATS,
        days: 7,
        history_days: 7,
        total_views: 0,
        daily: [{ date: "2026-12-30", views: 0, visitors: 0 }],
      },
    });
    const { text } = await call("get_page_analytics", { id: "pg_1", days: 90 });
    expect(calls[0]?.url).toContain("days=90");
    expect(text).toContain("90 days were requested; the plan keeps 7 days of history.");
    expect(text).not.toContain("Busiest day");
  });
});

describe("upload_page_image", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "linkpilot-mcp-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const MAX = 5 * 1024 * 1024;
  const IMAGE = {
    id: "img_1",
    url: "https://img.example.test/page-image/img_1.png",
    markdown: "![chart](https://img.example.test/page-image/img_1.png)",
    content_type: "image/png",
    bytes: PNG.length,
  };
  const file = (name: string, bytes: Buffer | string) => {
    const full = path.join(dir, name);
    writeFileSync(full, bytes);
    return full;
  };

  it("uploads a file by path, named after the file, and returns the snippet", async () => {
    const { calls, call } = await harness({ status: 201, body: IMAGE });
    const res = await call("upload_page_image", { path: file("chart.png", PNG) });
    expect(calls[0]).toMatchObject({
      url: `${DEFAULT_BASE_URL}/pages/images`,
      method: "POST",
      body: { data: PNG.toString("base64"), filename: "chart.png" },
    });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(IMAGE.markdown);
    expect(res.text).toMatch(/put this in the page's markdown/i);
  });

  it.each([
    ["PNG", PNG],
    ["JPEG", Buffer.from([0xff, 0xd8, 0xff, 0xe0])],
    ["GIF87a", Buffer.from("GIF87a..")],
    ["GIF89a", Buffer.from("GIF89a..")],
    ["WebP", Buffer.from("RIFF\0\0\0\0WEBPVP8 ")],
    ["exactly 5 MB", Buffer.concat([PNG, Buffer.alloc(MAX - PNG.length)])],
  ])("accepts base64 %s", async (_name, bytes) => {
    const { calls, call } = await harness({ status: 201, body: IMAGE });
    const res = await call("upload_page_image", { data_base64: bytes.toString("base64") });
    expect(res.isError).toBe(false);
    expect(calls[0]?.body).toEqual({ data: bytes.toString("base64") });
  });

  it("accepts a data URL and an explicit filename", async () => {
    const { calls, call } = await harness({ status: 201, body: IMAGE });
    await call("upload_page_image", {
      data_base64: `data:image/png;base64,${PNG.toString("base64")}`,
      filename: "q3.png",
    });
    expect(calls[0]?.body).toEqual({ data: PNG.toString("base64"), filename: "q3.png" });
  });

  const big = path.join(dir, "big.png");
  writeFileSync(big, PNG);
  truncateSync(big, MAX + 1);

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["neither input", {}, /exactly one of path or data_base64/],
    ["both inputs", { path: file("b.png", PNG), data_base64: PNG.toString("base64") }, /exactly one/],
    ["a missing file", { path: path.join(dir, "nope.png") }, /No file at/],
    ["a folder", { path: dir }, /Not a file/],
    ["an empty file", { path: file("empty.png", "") }, /empty/],
    ["SVG named .png", { path: file("x.png", "<svg xmlns='http://www.w3.org/2000/svg'/>") }, /PNG, JPEG, GIF or WebP.*SVG/],
    ["a text file", { path: file("keys.txt", "API_KEY=hunter2") }, /not a PNG/],
    ["RIFF that is not WebP", { data_base64: Buffer.from("RIFF\0\0\0\0WAVEfmt ").toString("base64") }, /not a PNG/],
    ["a file over 5 MB", { path: big }, /larger than 5 MB/],
    ["base64 over 5 MB", { data_base64: Buffer.concat([PNG, Buffer.alloc(MAX)]).toString("base64") }, /larger than 5 MB/],
    ["broken base64", { data_base64: "not base64!" }, /not valid base64/],
  ])("refuses %s without sending anything", async (_name, args, message) => {
    const { calls, call } = await harness({ status: 201, body: IMAGE });
    const res = await call("upload_page_image", args);
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(message);
    expect(res.text).not.toContain("hunter2");
    expect(calls).toHaveLength(0);
  });

  it("explains a full storage quota as a plan limit", async () => {
    const message = "This workspace has used its file storage.";
    const { call } = await harness({
      status: 402,
      body: { error: { code: "plan_limit", message, upgrade_url: "https://uselinkpilot.com/pricing" } },
    });
    const res = await call("upload_page_image", { data_base64: PNG.toString("base64") });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(message);
    expect(res.text).toMatch(/plan limit/i);
    expect(res.text).toContain("https://uselinkpilot.com/pricing");
  });
});

describe("page tools: a key without the scope", () => {
  it.each([
    ["get_page_analytics", { id: "pg_1" }, "pages.read"],
    ["create_page", { title: "t", markdown: "m" }, "pages.write"],
  ])("%s says which scope is missing and where to choose it", async (name, args, scope) => {
    const { call } = await harness({
      status: 403,
      body: { error: { code: "forbidden", message: `This API key needs the ${scope} scope.` } },
    });
    const res = await call(name, args);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("(forbidden, HTTP 403)");
    expect(res.text).toContain(`does not have the ${scope} scope`);
    expect(res.text).toContain("under API keys");
    expect(res.text).not.toContain("unknown_error");
  });

  it("names the scope even when the API's message does not", async () => {
    const { call } = await harness({
      status: 403,
      body: { error: { code: "forbidden", message: "This API key can only send conversion events." } },
    });
    expect((await call("list_pages")).text).toContain("does not have the pages.read scope");
    expect((await call("delete_page", { id: "pg_1" })).text).toContain(
      "does not have the pages.write scope",
    );
    expect((await call("whoami")).text).toContain("its scopes do not allow this");
  });

  it("leaves a 403 plan_required as a plan limit", async () => {
    const { call } = await harness({
      status: 403,
      body: { error: { code: "plan_required", message: "Not on this plan." } },
    });
    const { text } = await call("list_pages");
    expect(text).toMatch(/plan limit/i);
    expect(text).not.toMatch(/scope/i);
  });
});
