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
  /** The custom domain the page is on, or null for shrd.link. */
  domain: string | null;
  has_passphrase: boolean;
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
  domain?: string;
  passphrase?: string;
}

export interface UpdatePageBody {
  title?: string;
  markdown?: string;
  expires_at?: string | null;
  status?: "active" | "paused";
  /** null detaches the custom domain. */
  domain?: string | null;
  /** null removes the passphrase. */
  passphrase?: string | null;
}

export interface NamedViews {
  name: string;
  views: number;
}

export interface PageAnalytics {
  page_id: string;
  /** The window used, which the plan's history can make shorter than asked. */
  days: number;
  history_days: number | null;
  since: string;
  total_views: number;
  unique_visitors: number;
  daily: Array<{ date: string; views: number; visitors: number }>;
  countries: NamedViews[];
  referrers: NamedViews[];
  devices: NamedViews[];
  browsers: NamedViews[];
  operating_systems: NamedViews[];
}

export interface UploadImageBody {
  /** The image bytes, base64. */
  data: string;
  filename?: string;
}

export interface PageImage {
  id: string;
  url: string;
  /** Ready to paste into a page: ![alt](url). */
  markdown: string;
  content_type: string;
  bytes: number;
}

export interface PagesClient {
  create(body: CreatePageBody): Promise<Page>;
  list(query: { limit?: number; cursor?: string }): Promise<Paged<PageSummary>>;
  get(id: string): Promise<Page>;
  update(id: string, body: UpdatePageBody): Promise<Page>;
  delete(id: string): Promise<void>;
  analytics(id: string, days: number): Promise<PageAnalytics>;
  uploadImage(body: UploadImageBody): Promise<PageImage>;
}

export type PagesClientOptions = Pick<ClientOptions, "baseUrl" | "fetch" | "timeoutMs"> & {
  apiKey: string;
};

/** Mirrors the SDK's unexported `errorFromResponse`. */
async function toApiError(res: Response, method: string): Promise<LinkPilotApiError> {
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
  // An events-only key is refused with a message that names no pages scope.
  const scope = method === "GET" ? "pages.read" : "pages.write";
  const needsScope =
    envelope?.code === "forbidden" && !envelope.message?.includes(scope)
      ? ` This request needs the ${scope} scope.`
      : "";
  const retryAfter = res.headers.get("retry-after");

  return new LinkPilotApiError({
    code,
    status: res.status,
    message:
      (envelope?.message ||
        (known ? `LinkPilot API error: ${code}` : `LinkPilot API returned HTTP ${res.status}`)) +
      needsScope,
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
    opts: {
      body?: unknown;
      query?: Record<string, string | number | undefined>;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const url = new URL(baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? opts.timeoutMs ?? 20_000);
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

    if (!res.ok) throw await toApiError(res, method);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  const byId = (id: string) => `/pages/${encodeURIComponent(id)}`;
  return {
    create: (body) => request("POST", "/pages", { body }),
    list: (query) => request("GET", "/pages", { query }),
    get: (id) => request("GET", byId(id)),
    update: (id, body) => request("PATCH", byId(id), { body }),
    delete: (id) => request("DELETE", byId(id)),
    analytics: (id, days) => request("GET", `${byId(id)}/analytics`, { query: { days } }),
    // Up to 7 MB of base64, so a slow connection needs longer than 20 seconds.
    uploadImage: (body) => request("POST", "/pages/images", { body, timeoutMs: 60_000 }),
  };
}
