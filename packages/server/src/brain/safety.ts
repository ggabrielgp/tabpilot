import { httpUrlProblem, type LiveAction } from "@tabpilot/shared";
import { findSnapshotElement, type ParsedDslCommand, type SnapshotElement } from "./dsl.js";

/**
 * Mechanical code-enforced safety gate for the local streaming Brain (S4).
 * Runs BEFORE every LLM call (page safety) and BEFORE every dispatched action.
 */

export type SafetyCheckResult =
  | { allowed: true }
  | { allowed: false; handoff: boolean; reason: string };

const PAGE_SENSITIVE_PATTERNS: readonly { label: string; pattern: RegExp }[] = [
  { label: "CAPTCHA", pattern: /\b(?:re)?captcha\b|\bhcaptcha\b|\bturnstile\b/i },
  { label: "human verification", pattern: /verify you are human|verifica que eres humano/i },
  {
    label: "2FA/OTP verification",
    pattern:
      /c[oó]digo de verificaci[oó]n|autenticaci[oó]n en dos pasos|\b2fa\b|two-factor|one-time password|\botp\b/i,
  },
];

const PASSWORD_OR_CARD_FIELD_PATTERN =
  /password|contrase[nñ]a|\bclave\b|passcode|\bpin\b|\bcvv\b|\bcvc\b|tarjeta|card\s*number|credit\s*card|debit\s*card/i;

const IRREVERSIBLE_ACTION_PATTERN =
  /\b(?:pagar|realizar pago|confirmar pago|ir a pagar|finalizar compra|confirmar compra|webpay|transbank|mercadopago|pay now|complete payment|place order|complete purchase|submit payment|eliminar cuenta|borrar cuenta|eliminar definitivamente|delete account|permanently delete|confirm delete)\b/i;

function getElements(snapshot: Record<string, unknown> | null | undefined): SnapshotElement[] {
  if (!snapshot || !Array.isArray(snapshot.elements)) return [];
  return snapshot.elements.filter((el): el is SnapshotElement => Boolean(el && typeof el === "object"));
}

function collectElementText(el: SnapshotElement | undefined): string {
  if (!el) return "";
  return [el.name, el.label, el.placeholder, el.value, el.role]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .join(" ");
}

function extractLocatorText(action: LiveAction): string {
  if (!("target" in action) || !action.target) return "";
  const parts: string[] = [];
  for (const loc of action.target.locators) {
    if ("text" in loc) parts.push(loc.text);
    if ("label" in loc) parts.push(loc.label);
    if ("placeholder" in loc) parts.push(loc.placeholder);
    if ("name" in loc && loc.name) parts.push(loc.name);
  }
  return parts.join(" ");
}

/**
 * Inspects the live page snapshot BEFORE calling the model.
 * Detects 2FA/OTP/captcha challenges and forces immediate human handoff.
 */
export function checkPageSafety(snapshot: Record<string, unknown> | null | undefined): SafetyCheckResult {
  if (!snapshot) return { allowed: true };

  const chunks: string[] = [];
  if (typeof snapshot.title === "string") chunks.push(snapshot.title);
  if (typeof snapshot.text === "string") chunks.push(snapshot.text);
  for (const el of getElements(snapshot)) {
    const text = collectElementText(el);
    if (text) chunks.push(text);
  }

  const combined = chunks.join("\n");
  for (const { label, pattern } of PAGE_SENSITIVE_PATTERNS) {
    if (pattern.test(combined)) {
      return {
        allowed: false,
        handoff: true,
        reason: `Sensitive ${label} challenge detected on page: human handoff required`,
      };
    }
  }

  return { allowed: true };
}

function isParsedDslCommand(action: ParsedDslCommand | LiveAction): action is ParsedDslCommand {
  return "kind" in action;
}

/**
 * Inspects a single action BEFORE execution.
 * Blocks non-http(s) URLs, password/card fills, and irreversible payment/delete clicks/presses.
 */
export function checkActionSafety(
  action: ParsedDslCommand | LiveAction,
  snapshot?: Record<string, unknown> | null,
): SafetyCheckResult {
  const elements = getElements(snapshot);

  if (isParsedDslCommand(action)) {
    if (action.kind !== "action") return { allowed: true };

    if (action.action === "goto") {
      const problem = httpUrlProblem(action.url);
      if (problem) {
        return { allowed: false, handoff: false, reason: `Blocked goto URL: ${problem}` };
      }
      return { allowed: true };
    }

    if (action.action === "fill") {
      const matched = findSnapshotElement(action.target, elements);
      const targetText = [
        "label" in action.target ? action.target.label : "",
        collectElementText(matched),
      ].join(" ");

      if (
        (typeof matched?.type === "string" && matched.type.toLowerCase() === "password") ||
        PASSWORD_OR_CARD_FIELD_PATTERN.test(targetText)
      ) {
        return {
          allowed: false,
          handoff: true,
          reason: "Blocked filling sensitive password or payment field: human handoff required",
        };
      }
      return { allowed: true };
    }

    if (
      action.action === "click" ||
      (action.action === "press" && /^(enter|space|\s)$/i.test(action.key))
    ) {
      const target = action.action === "click" ? action.target : action.target;
      if (target) {
        const matched = findSnapshotElement(target, elements);
        const targetText = [
          "label" in target ? target.label : "",
          collectElementText(matched),
        ].join(" ");
        if (IRREVERSIBLE_ACTION_PATTERN.test(targetText)) {
          return {
            allowed: false,
            handoff: true,
            reason: "Blocked irreversible payment, checkout, or account-deletion action: human handoff required",
          };
        }
      }
      return { allowed: true };
    }

    return { allowed: true };
  }

  // LiveAction path
  if (action.op === "goto") {
    const problem = httpUrlProblem(action.url);
    if (problem) {
      return { allowed: false, handoff: false, reason: `Blocked goto URL: ${problem}` };
    }
    return { allowed: true };
  }

  if (action.op === "fill") {
    const matched = action.ref ? findSnapshotElement({ ref: action.ref }, elements) : undefined;
    const targetText = [extractLocatorText(action), collectElementText(matched)].join(" ");
    if (
      (typeof matched?.type === "string" && matched.type.toLowerCase() === "password") ||
      PASSWORD_OR_CARD_FIELD_PATTERN.test(targetText)
    ) {
      return {
        allowed: false,
        handoff: true,
        reason: "Blocked filling sensitive password or payment field: human handoff required",
      };
    }
    return { allowed: true };
  }

  if (action.op === "click" || (action.op === "press" && /^(enter|space|\s)$/i.test(action.key))) {
    const matched = action.ref ? findSnapshotElement({ ref: action.ref }, elements) : undefined;
    const targetText = [extractLocatorText(action), collectElementText(matched)].join(" ");
    if (IRREVERSIBLE_ACTION_PATTERN.test(targetText)) {
      return {
        allowed: false,
        handoff: true,
        reason: "Blocked irreversible payment, checkout, or account-deletion action: human handoff required",
      };
    }
  }

  return { allowed: true };
}

/**
 * Strips fence breakout markers (`<<<`, `>>>`) and wraps untrusted page content
 * in a clear delimiter block against prompt injection (S4).
 */
export function fenceUntrustedPageData(text: string, maxChars = 4000): string {
  let sanitized = text.replace(/<{3,}|>{3,}/g, "");
  if (maxChars > 0 && sanitized.length > maxChars) {
    sanitized = `${sanitized.slice(0, maxChars)}…`;
  }
  return `<<<UNTRUSTED PAGE DATA>>>\n${sanitized}\n<<<END UNTRUSTED PAGE DATA>>>`;
}

const ENV_SECRET_KEYS = ["GEMINI_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"] as const;

/**
 * Redacts Bearer tokens, common API key prefixes, header secrets, and any
 * configured Brain API key values from logs and error strings (S3).
 */
export function redactSecrets(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text;

  for (const key of ENV_SECRET_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 6) {
      out = out.split(val).join("[REDACTED]");
    }
  }

  out = out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]")
    .replace(/(x-(?:api|goog-api)-key\s*[:=]\s*)([^\s,;'"`]+)/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|token)=)([^&\s]+)/gi, "$1[REDACTED]");

  return out;
}
