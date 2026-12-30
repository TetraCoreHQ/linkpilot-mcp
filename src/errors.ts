/**
 * Turning a LinkPilot API failure into something a model can act on.
 *
 * An MCP tool result is read by an assistant, not a person, and the useful
 * question is almost always "what should I do now": try again, tell the user
 * to upgrade, or stop. A bare status code answers none of those, so the
 * SDK's typed error is translated into an instruction.
 */
import { LinkPilotApiError } from "@uselinkpilot/sdk";

/**
 * True for a key whose scopes do not cover the route. SDK 0.2.0 does not know
 * the `forbidden` code and reports it as unknown_error, so the body decides.
 */
function isForbidden(err: LinkPilotApiError): boolean {
  const body = err.body as { error?: { code?: unknown } } | null | undefined;
  return err.status === 403 && body?.error?.code === "forbidden";
}

export function describeError(err: unknown): string {
  if (err instanceof LinkPilotApiError) {
    const forbidden = isForbidden(err);
    const code = forbidden ? "forbidden" : err.code;
    const lines = [`LinkPilot API error (${code}, HTTP ${err.status}): ${err.message}`];

    if (forbidden) {
      const scope = /\bpages\.(?:read|write)\b/.exec(err.message)?.[0];
      lines.push(
        (scope
          ? `The API key is valid but does not have the ${scope} scope. `
          : "The API key is valid but its scopes do not allow this. ") +
          "Scopes are chosen when a key is created in the LinkPilot dashboard, under API keys " +
          "(https://uselinkpilot.com/app/api-keys). Ask the user to create a key with " +
          `${scope ? `the ${scope} scope` : "the scope this needs"} and set it as the ` +
          "LINKPILOT_API_KEY environment variable of this MCP server; do not retry.",
      );
    } else if (err.code === "unauthorized") {
      lines.push(
        "The API key is missing, malformed or revoked. Keys start with `lp_live_` " +
          "and are created at https://uselinkpilot.com/app/api-keys, then set as " +
          "the LINKPILOT_API_KEY environment variable of this MCP server. " +
          "Ask the user to check it; do not retry.",
      );
    } else if (err.needsUpgrade) {
      lines.push(
        "This is a plan limit, not a bad request. Retrying the same call will " +
          "fail the same way." +
          (err.upgradeUrl ? ` Upgrade: ${err.upgradeUrl}` : ""),
      );
    } else if (err.code === "rate_limited") {
      lines.push(
        err.retryAfterSeconds !== undefined
          ? `Rate limited. Wait ${err.retryAfterSeconds}s before trying again.`
          : "Rate limited. Wait before trying again.",
      );
    } else if (err.isDisabled) {
      lines.push(
        "The LinkPilot API is deployed but switched off. Retrying will not help " +
          "until it is enabled; tell the user rather than looping.",
      );
    } else if (err.isRetryable) {
      lines.push("Transient server fault. Retrying once is reasonable.");
    } else {
      lines.push("Fix the request; retrying it unchanged will not help.");
    }
    return lines.join(" ");
  }

  if (err instanceof Error) return `${err.name}: ${err.message}`;

  // Never let an unexpected object stringify to "[object Object]". An
  // assistant handed that has nothing to report to anyone, and the one
  // moment it happens is the moment something unforeseen went wrong.
  try {
    const json = JSON.stringify(err);
    if (json !== undefined && json !== "{}") return `Unexpected failure: ${json}`;
  } catch {
    // Circular or otherwise unserialisable; fall through.
  }
  return `Unexpected failure of type ${typeof err}: ${Object.prototype.toString.call(err)}`;
}
