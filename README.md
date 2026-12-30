# LinkPilot MCP server

Give an AI assistant a safe way to hand someone a credential.

[LinkPilot](https://uselinkpilot.com) secret links open **once** and then
destroy themselves, and the text is encrypted before it leaves this process.
This is an [MCP](https://modelcontextprotocol.io) server that exposes them as
tools, alongside short links and pages hosted from Markdown.

Product: <https://uselinkpilot.com> · Docs and API reference: <https://uselinkpilot.com/developers>

```
npx -y @uselinkpilot/mcp
```

## The problem it solves

Assistants hand people credentials constantly: a generated password, an API
key, a database connection string. Every ordinary way of delivering one is
bad. Pasted into chat, it lives in the history. Emailed, it lives forever.
Dropped in a ticket, it is indexed.

`create_secret_link` returns a URL that works exactly once:

> Here is the database password: https://shrd.link/s/p8mcaiitig#k=0hoNIO96aDJFoLsxaYPsP3_FeqUjb6t_w5lnSTcxkO0
>
> It opens once and then it is gone.

## Read this before you install it

**The plaintext passes through the assistant's context.** For the model to
create the secret, it has to see the secret.

This server protects the credential *in transit*, *at rest*, and *over time* —
it is encrypted before it is sent, LinkPilot cannot read it, and it survives a
single view. It does **not** hide the value from the model that is calling the
tool, and nothing built this way could.

So: use it to deliver a credential the assistant is already handling — one it
just generated, or one you have pasted in deliberately. If a secret must never
be seen by the assistant at all, create it yourself at
[uselinkpilot.com](https://uselinkpilot.com) or with the
[`linkpilot` CLI](https://www.npmjs.com/package/linkpilot) instead.

A security tool that oversells itself is worse than no tool, so that is stated
up front rather than in a footnote.

## What the encryption actually means

The API **will not accept a plaintext secret.** `POST /secrets` takes
ciphertext and an `enc_version`, and rejects a `payload` field outright.

Encryption happens in this process, via
[`@uselinkpilot/sdk`](https://www.npmjs.com/package/@uselinkpilot/sdk):
AES-GCM-256, with the key generated locally. The key travels in the URL's `#`
fragment, which browsers never send to a server. LinkPilot stores a blob it
holds no key for, and so cannot read it — nor can anyone who reaches its
database or its edge.

The corollary is not a caveat, it is the guarantee working: **there is no
recovery.** Lose the share URL and the secret is gone, including to us.

## Setup

Create an API key at
[uselinkpilot.com/app/api-keys](https://uselinkpilot.com/app/api-keys). Keys
begin with `lp_live_`. API access is available on every plan, including Free.

### Claude Code

```bash
claude mcp add linkpilot --env LINKPILOT_API_KEY=lp_live_your_key -- npx -y @uselinkpilot/mcp
```

### Claude Desktop, and other MCP clients

In `claude_desktop_config.json` (or your client's equivalent):

```json
{
  "mcpServers": {
    "linkpilot": {
      "command": "npx",
      "args": ["-y", "@uselinkpilot/mcp"],
      "env": { "LINKPILOT_API_KEY": "lp_live_your_key" }
    }
  }
}
```

The key is read from the environment only. It is never written to disk by this
server, and never echoed — not in a log line, not in an error, not truncated.

## Tools

| tool | what it does |
|---|---|
| `create_secret_link` | Encrypt text locally and return a one-time URL |
| `create_short_link` | Shorten a URL, with click tracking |
| `list_links` | List short links and their click counts |
| `create_page` | Publish Markdown as a web page and return a short share URL |
| `list_pages` | List pages with their state, views and expiry |
| `get_page` | Read one page, including its Markdown |
| `update_page` | Change a page's title, Markdown, expiry, custom domain or passphrase, or pause it |
| `delete_page` | Delete a page so its URL stops working |
| `get_page_analytics` | Views, visitors, countries, referrers and devices for one page |
| `upload_page_image` | Host an image and return a Markdown snippet for a page |
| `list_secrets` | Secret **metadata** only: status, views, expiry |
| `revoke_secret` | Destroy a secret link immediately |
| `whoami` | Plan, limits, usage and remaining rate budget |

`list_secrets` cannot return a secret's contents. No API route can — there is
no route that returns a payload or a key, which is what makes the guarantee
above structural rather than a promise.

`revoke_secret`, `delete_page` and `update_page` (which overwrites the old
content) are annotated `destructiveHint`, so a well-behaved client will confirm
before calling them. The six read-only tools are annotated as such, so it will
not nag about those.

### `create_secret_link`

| argument | |
|---|---|
| `secret` | The text to protect. Required. |
| `expires_in` | `"30m"`, `"2h"`, `"7d"`, or seconds. Optional. |
| `max_views` | 1 to 10, or `"unlimited"` (until it expires). Default 1. |
| `burn_after_read` | Older form of `max_views`: `true` is 1, `false` is no limit. Must agree with `max_views` if both are sent. |
| `passphrase` | A second factor the recipient must type. Any signed-in plan. |

`max_views` values other than 1 and `"unlimited"` need `@uselinkpilot/sdk`
with `maxViews` support. With an older SDK the secret falls back to one view,
never to more views than you asked for.

A passphrase is mixed into the key *and* sent as a salted verifier (PBKDF2 then
HKDF, derived by the SDK), so the server can refuse to hand over the ciphertext
at all. The passphrase itself is never
transmitted. Send it over a different channel from the link, or it adds
nothing.

### `create_page`

Turns Markdown into a mobile-friendly page at `https://shrd.link/<slug>`, for
anything too long or too structured for a text message.

| argument | |
|---|---|
| `title` | 1 to 200 characters. Required. |
| `markdown` | 1 to 100,000 characters. Required. |
| `expires_in_days` | Whole days, 1 or more. Optional. |
| `expires_at` | An exact time, ISO 8601 with a time zone. Optional. Send this or `expires_in_days`, not both. |
| `domain` | Hostname of a verified custom domain in your workspace. Optional. |
| `passphrase` | 4 to 128 characters that readers must type to open the page. Optional. |

**A page is not private.** It is marked as not for indexing, but anyone with the
link can read it unless you set a passphrase. Unlike a secret link, it is not
end-to-end encrypted, even with a passphrase. Put passwords and keys in
`create_secret_link`.

A page on a custom domain also keeps its `shrd.link` address. The path is always
generated. The passphrase is never returned by the API or shown in a tool result,
so keep a copy.

- Raw HTML and scripts are not rendered.
- Links must be `http(s)`, `mailto` or `tel`.
- Images load from an `https` address. Use `upload_page_image` to host a file.
- Every address a page links to is checked when the page is created or its
  content is edited. If one is flagged as unsafe, a new page is not created, and
  an edited page goes offline until an edit passes.

| plan | live pages | kept for up to |
|---|---|---|
| Free | 10 | 7 days |
| Pro | 250 | 90 days |
| Team | 1,000 | 365 days |
| Agency, Enterprise | unlimited | no expiry needed |

With no expiry given, a page gets the plan's maximum.

`update_page` takes the page `id` and any of `title`, `markdown`, `expires_at`
(or `null`), `status` (`"active"` or `"paused"`), `domain` (`null` detaches it) and
`passphrase` (`null` removes it). New Markdown replaces the whole page.

### `get_page_analytics`

| argument | |
|---|---|
| `id` | The page id. Required. |
| `days` | 1 to 365. Default 30. |

Returns a summary and the raw JSON, with views and visitors for each day. Your
plan sets how far back it goes. Free has 7 days.

### `upload_page_image`

| argument | |
|---|---|
| `path` | Path of an image file on the machine running this server. |
| `data_base64` | The image as base64. Send this or `path`, not both. |
| `filename` | Used for the alt text. Optional. Defaults to the name in `path`. |

Accepts PNG, JPEG, GIF or WebP up to 5 MB. The type is read from the file's
content, and SVG is refused. Both checks run before anything is sent.

The result includes a Markdown snippet to put in the page. An image that no page
uses is deleted after about a day. Anyone with the image URL can see the image,
even if the page has a passphrase. Images count toward your workspace's file
storage.

### API key scopes for pages

`list_pages`, `get_page` and `get_page_analytics` need the `pages.read` scope.
`create_page`, `update_page`, `delete_page` and `upload_page_image` need
`pages.write`. You choose scopes when you create a key in the LinkPilot dashboard,
under API keys.

## Verifying the encryption

You do not have to take any of this on trust.

The wire format is specified at
[uselinkpilot.com/developers](https://uselinkpilot.com/developers), and the
SDK's test suite runs the **same committed known-answer vectors** as the
LinkPilot web application and the reveal page served at the edge. Three
independent implementations, one set of vectors. If any of them disagreed
about a single byte, those tests would fail.

This server's own tests assert the negative directly: for every secret path,
the plaintext and the key must not appear anywhere in the request, and the key
taken from the returned share URL must decrypt exactly what was sent.

## Development

```bash
npm ci
npm run build
npm run typecheck
npm test
```

Tests run a real MCP `Client` against a real server over an in-memory
transport, with only the network stubbed, so the input schemas and the result
envelope are exercised the way a real host exercises them.

## Try it on Glama

[![LinkPilot MCP server](https://glama.ai/mcp/servers/TetraCoreHQ/linkpilot-mcp/badges/score.svg)](https://glama.ai/mcp/servers/TetraCoreHQ/linkpilot-mcp)

The [Glama listing](https://glama.ai/mcp/servers/TetraCoreHQ/linkpilot-mcp) lets you browse the server's tools and check its quality score before you install it, and test it online with the [MCP Inspector](https://glama.ai/mcp/inspector).

## Licence

MIT
