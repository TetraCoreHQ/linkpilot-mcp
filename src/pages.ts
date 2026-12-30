/**
 * A minimal client for the `/pages` routes of the LinkPilot API v1.
 *
 * WHY IT IS HERE: @uselinkpilot/sdk 0.2.0 has no pages methods, and its
 * request method is private, so there is nothing to call through. This copies
 * the SDK's conventions (base URL, bearer auth, timeout, error envelope) and
 * throws the SDK's own LinkPilotApiError, so `describeError` treats a failure
 * here exactly like one from the SDK. Once the SDK ships `client.pages`, this
 * file can go.
 */
import { API_ERROR_CODES, DEFAULT_BASE_URL, LinkPilotApiError } from "@uselinkpilot/sdk";
import type { ApiErrorCode, ClientOptions, Paged } from "@uselinkpilot/sdk";

export interface Page {
  id: string;
  slug: string;
  url: string;
  title: string;
  markdown: string;
  status: "active" | "paused";
  state: "live" | "expired" | "paused" | "removed";
  expires_at: string | null;
  view_count: number;
  last_viewed_at: string | null;
  scan_status: "pending" | "clean" | "flagged";
  created_at: string;
  updated_at: string;
}

/** List items leave out the Markdown. */
export type PageSummary = Omit<Page, "markdown">;

export interface CreatePageBody {
  title: string;
  markdown: string;
  expires_at?: string;
  expires_in_days?: number;
}

export interface UpdatePageBody {
  title?: string;
  markdown?: string;
  expires_at?: string | null;
  status?: "active" | "paused";
}

export interface PagesClient {
  create(body: CreatePageBody): Promise<Page>;
  list(query: { limit?: number; cursor?: string }): Promise<Paged<PageSummary>>;
  get(id: string): Promise<Page>;
  update(id: string, body: UpdatePageBody): Promise<Page>;
  delete(id: string): Promise<void>;
}

export type PagesClientOptions = Pick<ClientOptions, "baseUrl" | "fetch" | "timeoutMs"> & {
  apiKey: string;
};

/** Mirrors the SDK's unexported `errorFromResponse`. */
async function toApiError(res: Response): Promise<LinkPilotApiError> {
  let body: unknown;
  try {
    body = JSON.parse(await res.text());
  } catch {
    // Not JSON. The raw text is dropped: an HTML error page helps nobody.
  }
  const envelope = (
    body as { error?: { code?: string; message?: string; upgrade_url?: string } } | null | undefined
  )?.error;
  const known = (API_ERROR_CODES as readonly unknown[]).includes(envelope?.code);
  const code = known ? (envelope?.code as ApiErrorCode) : "unknown_error";
  const retryAfter = res.headers.get("retry-after");

  return new LinkPilotApiError({
    code,
    status: res.status,
    message:
      envelope?.message ||
      (known ? `LinkPilot API error: ${code}` : `LinkPilot API returned HTTP ${res.status}`),
    ...(envelope?.upgrade_url !== undefined ? { upgradeUrl: envelope.upgrade_url } : {}),
    ...(retryAfter && /^\d+$/.test(retryAfter) ? { retryAfterSeconds: Number(retryAfter) } : {}),
    body,
  });
}

export function createPagesClient(options: PagesClientOptions): PagesClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;

  async function request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; query?: Record<string, string | number | undefined> } = {},
  ): Promise<T> {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
    let res: Response;
    try {
      res = await doFetch(url.toString(), {
        method,
        headers: {
          "User-Agent": "@uselinkpilot/mcp",
          Authorization: `Bearer ${options.apiKey}`,
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) throw await toApiError(res);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  const byId = (id: string) => `/pages/${encodeURIComponent(id)}`;
  return {
    create: (body) => request("POST", "/pages", { body }),
    list: (query) => request("GET", "/pages", { query }),
    get: (id) => request("GET", byId(id)),
    update: (id, body) => request("PATCH", byId(id), { body }),
    delete: (id) => request("DELETE", byId(id)),
  };
}
