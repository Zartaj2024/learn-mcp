import { createRequestStateCodec } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Step 16: confirmations for destructive or irreversible tools.
 *
 * A stateless Worker cannot remember that it asked a question, so the
 * confirmation travels with the client. We seal that state with an HMAC
 * (the SDK's `createRequestStateCodec`) and bind it to the company, the
 * user, the tool and the exact arguments. A retry with a changed argument,
 * a token from another company or user, an expired token, or a tampered
 * token is refused before the handler touches data.
 *
 * Clients that support elicitation get a form asking the user to type the
 * tool's phrase. Clients without it use the two-call fallback: the first
 * call returns a summary and a `confirmationToken`, and the second call
 * must send the token and the phrase back.
 */

/** The phrase a person must type for each destructive tool. */
export const CONFIRMATION_PHRASES: Readonly<Record<string, string>> = {
  create_order: "CREATE ORDER",
  submit_draft: "SUBMIT DRAFT",
  clear_draft: "CLEAR DRAFT",
  bulk_import_orders: "IMPORT ORDERS",
  add_policy_document: "ADD POLICY",
  remove_member: "REMOVE MEMBER",
  approve_report: "APPROVE REPORT",
  answer_report_task: "ANSWER TASK",
  cancel_report_task: "CANCEL TASK",
  set_sales_threshold: "SET THRESHOLD",
};

export function confirmationPhrase(tool: string): string {
  return CONFIRMATION_PHRASES[tool] ?? `CONFIRM ${tool.toUpperCase()}`;
}

/** Optional fields every destructive tool exposes for the two-call fallback. */
export const confirmationFields = {
  confirmationToken: z
    .string()
    .min(32)
    .max(4096)
    .optional()
    .describe(
      "Only send this on the second call, exactly as the first call returned it.",
    ),
  confirmationPhrase: z
    .string()
    .max(64)
    .optional()
    .describe(
      "The exact phrase the first call asked the user to type, for example CREATE ORDER.",
    ),
};

export interface ConfirmationBinding {
  orgId: string;
  userId: string;
  tool: string;
  /** SHA-256 of the canonical JSON arguments, so a changed retry is refused. */
  argumentsDigest: string;
  /** Unix seconds, checked by the codec as well as by `verifyConfirmation`. */
  expiresAt: number;
}

export type ConfirmationSecret = string;

/** The sealed token survives five minutes; long enough to read, short enough to limit replay. */
export const CONFIRMATION_TTL_SECONDS = 300;

/**
 * Returns a human-readable problem when the confirmation key is unusable, or
 * null when it is strong enough. The transport uses this to fail closed before
 * a destructive tool can run.
 */
export function confirmationSecretProblem(
  secret: ConfirmationSecret | undefined,
): string | null {
  if (typeof secret !== "string" || secret.length < 32) {
    return "REQUEST_STATE_SECRET must be at least 32 characters.";
  }
  return null;
}

function codec(secret: ConfirmationSecret, ttlSeconds = CONFIRMATION_TTL_SECONDS) {
  const problem = confirmationSecretProblem(secret);
  if (problem !== null) {
    // Fail closed: never fall back to an unsigned confirmation.
    throw new Error(problem);
  }
  return createRequestStateCodec<ConfirmationBinding>({
    key: secret,
    ttlSeconds,
  });
}

/** Canonical JSON: object keys sorted, so equal arguments always hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export async function digestArguments(args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export interface ConfirmationRequest {
  tool: string;
  tenant: { orgId: string; userId: string };
  args: unknown;
}

/** Mint a sealed token bound to company, user, tool and arguments. */
export async function mintConfirmation(
  secret: ConfirmationSecret,
  request: ConfirmationRequest,
  ttlSeconds: number = CONFIRMATION_TTL_SECONDS,
): Promise<string> {
  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  return codec(secret, ttlSeconds).mint({
    orgId: request.tenant.orgId,
    userId: request.tenant.userId,
    tool: request.tool,
    argumentsDigest: await digestArguments(request.args),
    expiresAt,
  });
}

export type ConfirmationFailure =
  | "missing_token"
  | "malformed_token"
  | "expired_token"
  | "tampered_token"
  | "wrong_company"
  | "wrong_user"
  | "wrong_tool"
  | "changed_arguments"
  | "wrong_phrase";

export interface ConfirmationCheck {
  ok: boolean;
  reason?: ConfirmationFailure;
}

/**
 * Verify only the sealed token: integrity, expiry and the binding to the
 * current company, user, tool and exact arguments. The two-call fallback then
 * also checks the typed phrase; elicitation already proved the user answered,
 * so it uses this half on its own.
 */
export async function verifySealedRequest(
  secret: ConfirmationSecret,
  request: ConfirmationRequest,
  token: string | undefined,
): Promise<ConfirmationCheck> {
  if (typeof token !== "string" || token.trim() === "") {
    return { ok: false, reason: "missing_token" };
  }

  let binding: ConfirmationBinding;
  try {
    binding = await codec(secret).verify(token, undefined as never);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "expired") return { ok: false, reason: "expired_token" };
    if (message === "mac" || message === "bind") {
      return { ok: false, reason: "tampered_token" };
    }
    return { ok: false, reason: "malformed_token" };
  }

  if (binding.orgId !== request.tenant.orgId) {
    return { ok: false, reason: "wrong_company" };
  }
  if (binding.userId !== request.tenant.userId) {
    return { ok: false, reason: "wrong_user" };
  }
  if (binding.tool !== request.tool) {
    return { ok: false, reason: "wrong_tool" };
  }
  if (binding.argumentsDigest !== (await digestArguments(request.args))) {
    return { ok: false, reason: "changed_arguments" };
  }
  if (binding.expiresAt < Math.floor(Date.now() / 1000)) {
    return { ok: false, reason: "expired_token" };
  }
  return { ok: true };
}

/**
 * Verify a token and the typed phrase against the current caller and the
 * exact arguments. Every mismatch is a distinct reason so tests can prove
 * each refusal, while the caller only ever sees a generic message.
 */
export async function verifyConfirmation(
  secret: ConfirmationSecret,
  request: ConfirmationRequest,
  token: string | undefined,
  phrase: string | undefined,
): Promise<ConfirmationCheck> {
  const sealed = await verifySealedRequest(secret, request, token);
  if (!sealed.ok) return sealed;
  if (
    typeof phrase !== "string" ||
    phrase.trim().toUpperCase() !== confirmationPhrase(request.tool)
  ) {
    return { ok: false, reason: "wrong_phrase" };
  }
  return { ok: true };
}

/** A safe refusal: says what to do, never leaks why the MAC failed or any data. */
export function confirmationRefusal(tool: string, reason: ConfirmationFailure): string {
  const phrase = confirmationPhrase(tool);
  if (reason === "wrong_phrase") {
    return `That phrase did not match. Nothing was changed. Call ${tool} again and type exactly: ${phrase}`;
  }
  if (reason === "changed_arguments") {
    return `The request changed between the two calls, so it was refused. Nothing was changed. Start again and type ${phrase} to confirm the new values.`;
  }
  if (reason === "wrong_company" || reason === "wrong_user") {
    return "That confirmation belongs to a different person or company, so it was refused. Nothing was changed.";
  }
  if (reason === "expired_token") {
    return `That confirmation expired. Nothing was changed. Call ${tool} again and type ${phrase} to confirm.`;
  }
  return `A valid confirmation is required. Nothing was changed. Call ${tool} again and type ${phrase} to confirm.`;
}

/** Text for the first (fallback) call: a summary, the phrase and the sealed token. */
export function confirmationPrompt(
  tool: string,
  summary: string,
  token: string,
): string {
  return [
    `This action needs confirmation. Nothing has been changed yet.`,
    summary,
    `To continue, call ${tool} again with confirmationToken and confirmationPhrase set exactly to: ${confirmationPhrase(tool)}`,
    `The confirmation expires in ${CONFIRMATION_TTL_SECONDS / 60} minutes and only works for this exact request.`,
    ``,
    `confirmationToken: ${token}`,
  ].join("\n");
}

/**
 * Tools that change or destroy state and therefore need confirmation.
 * The Worker checks this set at the transport seam, so a new handler cannot
 * forget the check by omitting a call.
 */
export const DESTRUCTIVE_TOOLS: ReadonlySet<string> = new Set([
  "create_order",
  "submit_draft",
  "clear_draft",
  "bulk_import_orders",
  "add_policy_document",
  "remove_member",
  "invite_member",
  "update_company_settings",
  "approve_report",
  "answer_report_task",
  "cancel_report_task",
  "set_sales_threshold",
]);

export type DestructiveGate =
  | { action: "run" }
  | {
      action: "elicit";
      requestState: string;
      message: string;
      phrase: string;
    }
  | { action: "stop"; text: string; isError?: boolean };

/** Strip the confirmation-only fields so the digest covers business arguments. */
export function businessArguments(args: unknown): unknown {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return args ?? {};
  }
  const {
    confirmationToken: _token,
    confirmationPhrase: _phrase,
    ...rest
  } = args as Record<string, unknown>;
  return rest;
}

/**
 * Transport-level confirmation gate for every destructive tool. Runs before
 * the MCP handler, so the same checks protect tools that do not implement
 * them themselves.
 *
 * There are two paths:
 * - Elicitation (modern clients): the gate returns `elicit`, and the Worker
 *   sends a form-mode `input_required` result. The client retries with
 *   `inputResponses` and the sealed `requestState`, which the gate verifies.
 * - Two-call fallback (older or non-elicitation clients): the first call
 *   returns a summary and a sealed token, and the second call sends the
 *   token and phrase as ordinary tool arguments.
 */
export async function gateDestructiveCall(options: {
  secret: string;
  tool: string;
  tenant: { orgId: string; userId: string };
  args: unknown;
  allowElicitation?: boolean;
  inputResponses?: Record<string, unknown>;
  requestState?: string;
}): Promise<DestructiveGate> {
  const record =
    options.args !== null && typeof options.args === "object"
      ? (options.args as Record<string, unknown>)
      : {};
  const request = {
    tool: options.tool,
    tenant: options.tenant,
    args: businessArguments(record),
  };

  // Elicitation retry: the user's typed phrase arrives in inputResponses and
  // the sealed binding arrives in requestState. A response from another
  // company or user, an expired state or a changed argument is refused.
  const elicited = options.inputResponses?.confirm;
  if (elicited !== undefined) {
    const response =
      elicited !== null && typeof elicited === "object"
        ? (elicited as Record<string, unknown>)
        : {};
    const content =
      response.content !== null && typeof response.content === "object"
        ? (response.content as Record<string, unknown>)
        : {};
    const typed =
      typeof content.phrase === "string" ? content.phrase : undefined;
    const accepted = response.action === "accept";
    const sealed = await verifySealedRequest(
      options.secret,
      request,
      options.requestState,
    );
    if (
      !accepted ||
      !sealed.ok ||
      typeof typed !== "string" ||
      typed.trim().toUpperCase() !== confirmationPhrase(options.tool)
    ) {
      const reason = !sealed.ok
        ? (sealed.reason ?? "missing_token")
        : accepted
          ? "wrong_phrase"
          : "missing_token";
      return {
        action: "stop",
        text: confirmationRefusal(options.tool, reason),
        isError: true,
      };
    }
    return { action: "run" };
  }

  const token =
    typeof record.confirmationToken === "string"
      ? record.confirmationToken
      : undefined;
  const phrase =
    typeof record.confirmationPhrase === "string"
      ? record.confirmationPhrase
      : undefined;

  if (token === undefined) {
    const minted = await mintConfirmation(options.secret, request);
    if (options.allowElicitation) {
      return {
        action: "elicit",
        requestState: minted,
        message: `Run ${options.tool}? This action changes data and cannot always be undone. Nothing has been changed yet. Type ${confirmationPhrase(options.tool)} to confirm.`,
        phrase: confirmationPhrase(options.tool),
      };
    }
    return {
      action: "stop",
      text: confirmationPrompt(
        options.tool,
        `It would run ${options.tool} with the arguments in this call.`,
        minted,
      ),
    };
  }

  const check = await verifyConfirmation(
    options.secret,
    request,
    token,
    phrase,
  );
  if (!check.ok) {
    return {
      action: "stop",
      text: confirmationRefusal(options.tool, check.reason ?? "missing_token"),
      isError: true,
    };
  }
  return { action: "run" };
}

