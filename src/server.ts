/**
 * The LinkPilot MCP server.
 *
 * WHY THIS EXISTS, AND THE ONE CAVEAT THAT MATTERS
 *
 * Assistants hand people credentials constantly: a generated password, an
 * API key, a connection string. The usual ways of doing it are all bad. In
 * chat it persists in the history; in an email it persists forever.
 *
 * `create_secret_link` instead returns a URL that opens exactly once. The
 * plaintext is encrypted HERE, in this process, by the LinkPilot SDK. The
 * API is handed ciphertext and refuses plaintext outright. The key rides in
 * the URL's `#` fragment, which browsers never transmit, so LinkPilot stores
 * a blob it holds no key for.
 *
 * THE CAVEAT, stated plainly because a security tool that oversells itself
 * is worse than no tool: for the assistant to create the secret, the
 * plaintext must pass through the assistant's context. This server protects
 * the secret in transit and at rest, and shortens its life to a single view.
 * It does not and cannot hide it from the model that is calling it. If a
 * secret must never be seen by the assistant at all, the user should create
 * it themselves on the website or with the CLI.
 *
 * Everything else in this file is arrangement. That paragraph is the product.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LinkPilot } from "@uselinkpilot/sdk";
import type { CreatedSecret, CreateSecretInput } from "@uselinkpilot/sdk";
import { z } from "zod";
import { describeError } from "./errors.js";
import type { PagesClient, PageSummary, UpdatePageBody } from "./pages.js";

export const SERVER_NAME = "linkpilot";
export const SERVER_VERSION = "0.1.7";

/** A tool result. `isError` is what tells the assistant not to trust the text. */
type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

const ok = (text: string): Result => ({ content: [{ type: "text", text }] });
const fail = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

/** Run a call and turn any failure into an actionable message, never a throw. */
async function attempt(fn: () => Promise<string>): Promise<Result> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(describeError(err));
  }
}

const TTL_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400 };

/**
 * Accepts "30m", "2h", "7d" or a bare number of seconds.
 *
 * Models reliably produce human durations and unreliably produce seconds, so
 * taking both removes a whole class of "expired in 2 minutes" surprises.
 */
export function parseTtl(input: string | undefined): number | undefined {
  if (input === undefined || input.trim() === "") return undefined;
  const text = input.trim().toLowerCase();

  const withUnit = /^(\d+)\s*([smhd])$/.exec(text);
  if (withUnit) {
    const n = Number(withUnit[1]);
    const unit = TTL_UNITS[withUnit[2] as string];
    if (!Number.isFinite(n) || n <= 0 || unit === undefined) {
      throw new Error(`Could not read "${input}" as a duration.`);
    }
    return n * unit;
  }

  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n <= 0) throw new Error("A time to live must be greater than zero.");
    return n;
  }

  throw new Error(
    `Could not read "${input}" as a duration. Use 30m, 2h, 7d, or a number of seconds.`,
  );
}

/**
 * `max_views` wins; `burn_after_read` is the older spelling and must agree
 * with it. Returns 1..10, or null for no view limit, or undefined when neither
 * was given (the API then applies its default of 1).
 */
export function resolveMaxViews(
  maxViews: number | "unlimited" | undefined,
  burnAfterRead: boolean | undefined,
): number | null | undefined {
  const fromMax = maxViews === undefined ? undefined : maxViews === "unlimited" ? null : maxViews;
  if (fromMax === undefined) {
    return burnAfterRead === undefined ? undefined : burnAfterRead ? 1 : null;
  }
  if (burnAfterRead !== undefined && burnAfterRead !== (fromMax === 1)) {
    throw new Error(
      "burn_after_read and max_views disagree: burn_after_read true means max_views 1. Send only max_views.",
    );
  }
  return fromMax;
}

/**
 * `maxViews` needs @uselinkpilot/sdk with max_views support. `burnAfterRead`
 * is sent alongside only where it means the same thing (1 or unlimited), so
 * an older SDK that drops `maxViews` falls back to the API default of one
 * view, never to more views than were asked for.
 */
function viewsInput(views: number | null | undefined): Record<string, unknown> {
  if (views === undefined) return {};
  if (views === 1) return { maxViews: 1, burnAfterRead: true };
  if (views === null) return { maxViews: null, burnAfterRead: false };
  return { maxViews: views };
}

/**
 * `pages` is separate because the SDK client cannot reach /pages yet and does
 * not expose its API key. Without it the page tools are not registered, so an
 * existing caller of createServer(client) is unaffected.
 */
export function createServer(client: LinkPilot, pages?: PagesClient): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "create_secret_link",
    {
      title: "Create a one-time secret link",
      description:
        "Share a password, API key, token or private note as a link that self-destructs " +
        "after it is opened once. The text is encrypted in this process before it is sent; " +
        "LinkPilot receives ciphertext and cannot read it. Use this instead of putting a " +
        "credential in a chat message or an email. Returns a share URL that must be sent " +
        "to the recipient EXACTLY as given: the part after '#' is the decryption key, and " +
        "the link opens nothing without it. Nobody, including LinkPilot, can recover the " +
        "secret if the URL is lost. Note that the plaintext passes through this " +
        "conversation; if it must never be seen here, tell the user to create it " +
        "themselves at uselinkpilot.com instead.",
      inputSchema: {
        secret: z
          .string()
          .min(1)
          .describe("The text to protect. Encrypted here; never sent in the clear."),
        expires_in: z
          .string()
          .optional()
          .describe('How long until it expires: "30m", "2h", "7d", or a number of seconds.'),
        max_views: z
          .union([z.number().int().min(1).max(10), z.literal("unlimited")])
          .optional()
          .describe(
            'How many times it can be opened before it is destroyed: 1 to 10, or "unlimited" ' +
              "(until it expires). Default 1. Raise it only if asked.",
          ),
        burn_after_read: z
          .boolean()
          .optional()
          .describe("Older form of max_views: true is 1 view, false is no view limit. Prefer max_views."),
        passphrase: z
          .string()
          .optional()
          .describe(
            "Optional second factor on any signed-in plan. The recipient must type it to decrypt. " +
              "Send it over a DIFFERENT channel than the link, or it adds nothing.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const ttl = parseTtl(args.expires_in);
        const views = resolveMaxViews(args.max_views, args.burn_after_read);
        const created = (await client.secrets.create({
          secret: args.secret,
          ...(ttl !== undefined ? { ttlSeconds: ttl } : {}),
          ...viewsInput(views),
          ...(args.passphrase !== undefined ? { passphrase: args.passphrase } : {}),
        } as CreateSecretInput)) as CreatedSecret & { maxViews?: number | null };
        const maxViews = created.maxViews !== undefined
          ? created.maxViews
          : created.burnAfterRead
            ? 1
            : null;

        const lines = [
          "Secret link created. Send this URL, complete and unaltered:",
          "",
          created.shareUrl,
          "",
          `id: ${created.id}  (use it to revoke; it cannot reveal the secret)`,
          maxViews === 1
            ? "Destroyed after the first view."
            : maxViews === null
              ? "No view limit: it can be opened any number of times until it expires."
              : `Destroyed after ${maxViews} views.`,
          created.expiresAt ? `Expires ${created.expiresAt}.` : "No expiry set.",
        ];
        if (args.passphrase !== undefined) {
          lines.push("Passphrase required. Send it over a different channel than the link.");
        }
        lines.push(
          "",
          "Do not trim anything after the '#': that is the decryption key, and it is not " +
            "recoverable. Do not post this link anywhere it may be opened by someone other " +
            "than the recipient, because the first viewer consumes it.",
        );
        return lines.join("\n");
      }),
  );

  server.registerTool(
    "create_short_link",
    {
      title: "Create a short link",
      description:
        "Shorten a URL to a branded LinkPilot short link with click tracking. " +
        "For public URLs. To share something private, use create_secret_link instead.",
      inputSchema: {
        url: z.string().url().describe("The destination URL, including https://."),
        slug: z
          .string()
          .optional()
          .describe("Custom path, for example 'launch'. Omit for a generated one."),
        domain: z
          .string()
          .optional()
          .describe("A custom domain on the account. Omit for the default."),
        title: z.string().optional().describe("A label, shown in the dashboard only."),
        tags: z.array(z.string()).optional().describe("Tags for filtering in the dashboard."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const link = await client.links.create({
          url: args.url,
          ...(args.slug !== undefined ? { slug: args.slug } : {}),
          ...(args.domain !== undefined ? { domain: args.domain } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
        });
        return `Short link created:\n\n${link.short_url}\n\n-> ${link.url}\nid: ${link.id}`;
      }),
  );

  server.registerTool(
    "list_links",
    {
      title: "List short links",
      description: "List short links on the account, newest first, with click counts.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("How many to return. Default 20."),
        cursor: z
          .string()
          .optional()
          .describe("Cursor from a previous call, to fetch the next page."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const page = await client.links.list({
          limit: args.limit ?? 20,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        });
        if (page.data.length === 0) return "No short links on this account yet.";
        const rows = page.data.map((l) => {
          const extra = l.title ? ` | ${l.title}` : "";
          return `${l.short_url}  ->  ${l.url}\n  ${l.total_clicks} clicks | id ${l.id}${extra}`;
        });
        const more = page.next_cursor
          ? `\n\nMore available. Next cursor: ${page.next_cursor}`
          : "";
        return rows.join("\n\n") + more;
      }),
  );

  server.registerTool(
    "list_secrets",
    {
      title: "List secret links",
      description:
        "List secret links on the account. METADATA ONLY: status, view count and expiry. " +
        "No route can return the secret text or the key, by design, so this cannot be used " +
        "to read a secret back. Use it to check whether one has been opened yet.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("How many to return. Default 20."),
        cursor: z
          .string()
          .optional()
          .describe("Cursor from a previous call, to fetch the next page."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const page = await client.secrets.list({
          limit: args.limit ?? 20,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        });
        if (page.data.length === 0) return "No secret links on this account yet.";
        const rows = page.data.map((s) => {
          const bits = [
            `status ${s.status}`,
            `${s.view_count} view${s.view_count === 1 ? "" : "s"}`,
            s.burn_after_views === 1
              ? "burn after read"
              : s.burn_after_views === null
                ? "no view limit"
                : `up to ${s.burn_after_views} views`,
          ];
          if (s.passphrase_protected) bits.push("passphrase");
          if (s.expires_at) bits.push(`expires ${s.expires_at}`);
          return `id ${s.id}\n  ${bits.join(" | ")}`;
        });
        const more = page.next_cursor
          ? `\n\nMore available. Next cursor: ${page.next_cursor}`
          : "";
        return rows.join("\n\n") + more;
      }),
  );

  server.registerTool(
    "revoke_secret",
    {
      title: "Revoke a secret link",
      description:
        "Destroy a secret link immediately so it can never be opened. Irreversible. " +
        "Use it when a secret was shared by mistake or is no longer needed.",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .describe("The secret's id, from create_secret_link or list_secrets."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        await client.secrets.revoke(args.id);
        return `Secret ${args.id} revoked. The link is dead and the ciphertext is gone.`;
      }),
  );

  server.registerTool(
    "whoami",
    {
      title: "Show the LinkPilot account",
      description:
        "Show the workspace, plan, limits, usage and remaining rate budget for the " +
        "configured API key. Useful for checking a limit before a bulk operation, or for " +
        "confirming which account is connected.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () =>
      attempt(async () => {
        const me = await client.me();
        const cap = (v: number | null) => (v === null ? "unlimited" : String(v));
        return [
          `Workspace: ${me.tenant.name}`,
          `Plan: ${me.plan.name}`,
          "",
          `Links:   ${me.usage.links} of ${cap(me.limits.max_links)}`,
          `Secrets: ${me.usage.secrets} active of ${cap(me.limits.max_active_secrets)}`,
          `Domains: ${me.usage.domains} of ${cap(me.limits.max_domains)}`,
          `Passphrase-protected secrets: ${
            me.limits.secret_passphrase_enabled ? "available" : "not on this plan"
          }`,
          "",
          `Rate limit: ${me.rate_limit.remaining} of ${me.rate_limit.limit_per_hour} left ` +
            `this hour (resets ${me.rate_limit.reset_at}).`,
        ].join("\n");
      }),
  );

  if (pages) registerPageTools(server, pages);

  return server;
}

const pageTitle = z.string().min(1).max(200);
const pageMarkdown = z.string().min(1).max(100_000);
const pageExpiry = z.iso.datetime({ offset: true });
const pageId = z.string().min(1).describe("The page's id, from create_page or list_pages.");

const MARKDOWN_RULES =
  "Raw HTML and scripts are not rendered. Links must be http(s), mailto or tel. " +
  "Images need an https address; there is no upload.";

/** The facts about a page worth repeating after any call that returns one. */
function pageFacts(p: PageSummary): string {
  const bits = [
    `state ${p.state}`,
    `${p.view_count} view${p.view_count === 1 ? "" : "s"}`,
    p.expires_at ? `expires ${p.expires_at}` : "no expiry",
  ];
  if (p.scan_status !== "clean") bits.push(`link check ${p.scan_status}`);
  return `id ${p.id}\n  ${bits.join(" | ")}`;
}

function registerPageTools(server: McpServer, pages: PagesClient): void {
  server.registerTool(
    "create_page",
    {
      title: "Create a page from Markdown",
      description:
        "Publish Markdown as a clean, mobile-friendly web page and get back a short share URL. " +
        "Use it for anything too long or too structured for a text message: a report, a long " +
        "email, notes, a table. Give the user the URL from the result. " +
        "A page is NOT private: search engines are told not to index it, but anyone with the " +
        "link can read it. Never put a password, API key or other secret in a page; use " +
        "create_secret_link for that. " +
        MARKDOWN_RULES +
        " Expiry depends on the plan: Free keeps a page up to 7 days, Pro up to 90, Team up to " +
        "365; agency and enterprise plans need no expiry. With no expiry given, the page gets " +
        "the plan's maximum. Every address the page links to is checked first, and the page is " +
        "not created if one is flagged as unsafe.",
      inputSchema: {
        title: pageTitle.describe("The page title, 1 to 200 characters."),
        markdown: pageMarkdown.describe(
          `The page content as Markdown, 1 to 100,000 characters. ${MARKDOWN_RULES}`,
        ),
        expires_in_days: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Days until the page expires. Send this or expires_at, not both."),
        expires_at: pageExpiry
          .optional()
          .describe(
            'Exact expiry in the future, ISO 8601 with a time zone, for example "2027-03-01T17:00:00Z". ' +
              "Send this or expires_in_days, not both.",
          ),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        if (args.expires_at !== undefined && args.expires_in_days !== undefined) {
          throw new Error("Send expires_at or expires_in_days, not both.");
        }
        const page = await pages.create({
          title: args.title,
          markdown: args.markdown,
          ...(args.expires_at !== undefined ? { expires_at: args.expires_at } : {}),
          ...(args.expires_in_days !== undefined ? { expires_in_days: args.expires_in_days } : {}),
        });
        return (
          `Page created. Give the user this URL:\n\n${page.url}\n\n${pageFacts(page)}\n\n` +
          "Anyone with the link can read it."
        );
      }),
  );

  server.registerTool(
    "list_pages",
    {
      title: "List pages",
      description:
        "List the Markdown pages on the account with their URL, state, view count and expiry. " +
        "The Markdown is not included; use get_page to read it.",
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("How many to return. Default 20."),
        cursor: z
          .string()
          .optional()
          .describe("Cursor from a previous call, to fetch the next page of results."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const result = await pages.list({
          limit: args.limit ?? 20,
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        });
        const more = result.next_cursor
          ? `\n\nMore available. Next cursor: ${result.next_cursor}`
          : "";
        if (result.data.length === 0 && !more) return "No pages to show.";
        return result.data.map((p) => `${p.url}  ${p.title}\n${pageFacts(p)}`).join("\n\n") + more;
      }),
  );

  server.registerTool(
    "get_page",
    {
      title: "Get a page",
      description:
        "Read one page: its URL, title, state, view count, expiry and full Markdown. " +
        "Call it before update_page when changing part of a page, because an update replaces " +
        "the whole Markdown.",
      inputSchema: { id: pageId },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const p = await pages.get(args.id);
        const viewed = p.last_viewed_at ? `\n  last viewed ${p.last_viewed_at}` : "";
        return `${p.url}  ${p.title}\n${pageFacts(p)}${viewed}\n\nMarkdown:\n\n${p.markdown}`;
      }),
  );

  server.registerTool(
    "update_page",
    {
      title: "Update a page",
      description:
        "Change a page's title, Markdown or expiry, or pause and resume it. The URL stays the " +
        "same. Send only the fields to change. New Markdown REPLACES the whole page, so call " +
        "get_page first to edit part of it. " +
        MARKDOWN_RULES +
        " A content edit checks every address the page links to again: if one is flagged as " +
        "unsafe the call fails and the page is taken offline until an edit passes, so tell the " +
        "user and fix the link. Anyone with the link can read the page, so never add a secret.",
      inputSchema: {
        id: pageId,
        title: pageTitle.optional().describe("New title, 1 to 200 characters."),
        markdown: pageMarkdown
          .optional()
          .describe("The complete new Markdown, 1 to 100,000 characters. Replaces the old content."),
        expires_at: pageExpiry
          .nullable()
          .optional()
          .describe(
            "New expiry in the future, ISO 8601 with a time zone. null asks for no expiry, " +
              "subject to the plan's maximum.",
          ),
        status: z
          .enum(["active", "paused"])
          .optional()
          .describe('"paused" takes the page offline; "active" puts it back.'),
      },
      annotations: {
        readOnlyHint: false,
        // The previous Markdown is overwritten and this server cannot restore it.
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        const body: UpdatePageBody = {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.markdown !== undefined ? { markdown: args.markdown } : {}),
          ...(args.expires_at !== undefined ? { expires_at: args.expires_at } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
        };
        if (Object.keys(body).length === 0) {
          throw new Error("Nothing to change. Send title, markdown, expires_at or status.");
        }
        const page = await pages.update(args.id, body);
        return `Page updated:\n\n${page.url}\n\n${page.title}\n${pageFacts(page)}`;
      }),
  );

  server.registerTool(
    "delete_page",
    {
      title: "Delete a page",
      description:
        "Delete a page so its URL stops working. This server cannot undo it. To take a page " +
        "offline for a while, use update_page with status paused instead.",
      inputSchema: { id: pageId },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      attempt(async () => {
        await pages.delete(args.id);
        return `Page ${args.id} deleted. Its URL no longer works.`;
      }),
  );
}
