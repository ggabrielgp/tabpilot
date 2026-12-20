import type { LiveAction, Target } from "@tabpilot/shared";

/**
 * Compact single-line Brain DSL, semantic target resolver, StreamGuard, and
 * incremental line parser (S6).
 */

export type DslTarget = { ref: string } | { label: string };

export type ParsedDslAction =
  | { kind: "action"; action: "goto"; url: string }
  | { kind: "action"; action: "click"; target: DslTarget }
  | { kind: "action"; action: "fill"; target: DslTarget; value: string }
  | { kind: "action"; action: "select"; target: DslTarget; value: string }
  | { kind: "action"; action: "press"; key: string; target?: DslTarget }
  | { kind: "action"; action: "scroll"; direction: "up" | "down" | "top" | "bottom"; amount?: number; ref?: string }
  | { kind: "action"; action: "wait"; mode: "text"; text: string }
  | { kind: "action"; action: "wait"; mode: "gone"; target: DslTarget }
  | { kind: "action"; action: "wait"; mode: "settled" };

export type ParsedDslCommand =
  | ParsedDslAction
  | { kind: "handoff"; reason: string }
  | { kind: "done"; summary: string };

export type ParseDslResult =
  | { ok: true; command: ParsedDslCommand }
  | { ok: false; error: string };

export interface SnapshotElement {
  ref?: string;
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  type?: string;
  value?: string;
  tag?: string;
  [key: string]: unknown;
}

const LIVE_REF_RE = /^e[1-9][0-9]{0,4}$/;
const LEADING_LIST_MARKER_RE = /^(?:[-*•]+|\d+[.)])\s+/;

type Token =
  | { kind: "string"; value: string }
  | { kind: "at_string"; value: string }
  | { kind: "word"; value: string };

function tokenizeLine(input: string): { ok: true; tokens: Token[] } | { ok: false; error: string } {
  const tokens: Token[] = [];
  let i = 0;

  const readQuoted = (startIndex: number): { ok: true; value: string; nextIndex: number } | { ok: false; error: string } => {
    let j = startIndex + 1; // skip opening "
    let out = "";
    while (j < input.length) {
      const ch = input[j]!;
      if (ch === "\\") {
        if (j + 1 >= input.length) {
          return { ok: false, error: "unterminated escape sequence in quoted string" };
        }
        const next = input[j + 1]!;
        if (next === '"' || next === "\\") {
          out += next;
        } else if (next === "n") {
          out += "\n";
        } else if (next === "t") {
          out += "\t";
        } else {
          out += next;
        }
        j += 2;
        continue;
      }
      if (ch === '"') {
        return { ok: true, value: out, nextIndex: j + 1 };
      }
      out += ch;
      j += 1;
    }
    return { ok: false, error: "unterminated quoted string" };
  };

  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i]!)) i += 1;
    if (i >= input.length) break;

    const ch = input[i]!;
    if (ch === '"') {
      const parsed = readQuoted(i);
      if (!parsed.ok) return parsed;
      tokens.push({ kind: "string", value: parsed.value });
      i = parsed.nextIndex;
      continue;
    }

    if (ch === "@" && input[i + 1] === '"') {
      const parsed = readQuoted(i + 1);
      if (!parsed.ok) return parsed;
      tokens.push({ kind: "at_string", value: parsed.value });
      i = parsed.nextIndex;
      continue;
    }

    let j = i;
    while (j < input.length && !/\s/.test(input[j]!)) j += 1;
    tokens.push({ kind: "word", value: input.slice(i, j) });
    i = j;
  }

  return { ok: true, tokens };
}

function parseTargetToken(token: Token | undefined): DslTarget | null {
  if (!token) return null;
  if (token.kind === "word" && LIVE_REF_RE.test(token.value)) {
    return { ref: token.value };
  }
  if (token.kind === "at_string" && token.value.trim().length > 0) {
    return { label: token.value.trim() };
  }
  return null;
}

export function parseDslLine(rawLine: string): ParseDslResult {
  const cleaned = rawLine.trim().replace(LEADING_LIST_MARKER_RE, "").trim();
  if (cleaned.length === 0) {
    return { ok: false, error: "empty command line" };
  }

  const tokenized = tokenizeLine(cleaned);
  if (!tokenized.ok) {
    return { ok: false, error: tokenized.error };
  }

  const [verbToken, ...args] = tokenized.tokens;
  if (!verbToken || verbToken.kind !== "word") {
    return { ok: false, error: "command must start with a verb" };
  }

  const verb = verbToken.value.toLowerCase();

  switch (verb) {
    case "goto": {
      if (args.length !== 1) {
        return { ok: false, error: 'goto requires a single URL: goto "https://..."' };
      }
      const rawUrl = args[0]!;
      let url = rawUrl.value.trim();
      if (rawUrl.kind === "word") {
        if (
          (url.startsWith("'") && url.endsWith("'")) ||
          (url.startsWith("`") && url.endsWith("`"))
        ) {
          url = url.slice(1, -1).trim();
        }
      } else if (rawUrl.kind !== "string") {
        return { ok: false, error: 'goto requires a single URL: goto "https://..."' };
      }
      if (url.length === 0) {
        return { ok: false, error: 'goto requires a single URL: goto "https://..."' };
      }
      return { ok: true, command: { kind: "action", action: "goto", url } };
    }

    case "click": {
      if (args.length !== 1) {
        return { ok: false, error: 'click requires one target: click e12 or click @"Label"' };
      }
      const target = parseTargetToken(args[0]);
      if (!target) {
        return { ok: false, error: 'invalid click target: expected e<n> or @"Label"' };
      }
      return { ok: true, command: { kind: "action", action: "click", target } };
    }

    case "fill": {
      if (args.length !== 2) {
        return { ok: false, error: 'fill requires a target and quoted value: fill e12 "value"' };
      }
      const target = parseTargetToken(args[0]);
      if (!target) {
        return { ok: false, error: 'invalid fill target: expected e<n> or @"Label"' };
      }
      if (args[1]?.kind !== "string") {
        return { ok: false, error: "fill value must be a quoted string" };
      }
      return { ok: true, command: { kind: "action", action: "fill", target, value: args[1].value } };
    }

    case "select": {
      if (args.length !== 2) {
        return { ok: false, error: 'select requires a target and quoted option: select e12 "option"' };
      }
      const target = parseTargetToken(args[0]);
      if (!target) {
        return { ok: false, error: 'invalid select target: expected e<n> or @"Label"' };
      }
      if (args[1]?.kind !== "string") {
        return { ok: false, error: "select option must be a quoted string" };
      }
      return { ok: true, command: { kind: "action", action: "select", target, value: args[1].value } };
    }

    case "press": {
      if (args.length === 1) {
        const keyTok = args[0]!;
        if ((keyTok.kind === "word" || keyTok.kind === "string") && keyTok.value.length > 0 && keyTok.value.length <= 32) {
          return { ok: true, command: { kind: "action", action: "press", key: keyTok.value } };
        }
        return { ok: false, error: "press key must be a non-empty key name" };
      }
      if (args.length === 2) {
        const target = parseTargetToken(args[0]);
        const keyTok = args[1]!;
        if (!target) {
          return { ok: false, error: 'invalid press target: expected e<n> or @"Label"' };
        }
        if ((keyTok.kind === "word" || keyTok.kind === "string") && keyTok.value.length > 0 && keyTok.value.length <= 32) {
          return { ok: true, command: { kind: "action", action: "press", target, key: keyTok.value } };
        }
        return { ok: false, error: "press key must be a non-empty key name" };
      }
      return { ok: false, error: "press requires a key or target + key" };
    }

    case "scroll": {
      if (args.length < 1 || args.length > 3) {
        return { ok: false, error: "scroll requires direction (up|down|top|bottom) and optional amount/ref" };
      }
      let direction: "up" | "down" | "top" | "bottom" | undefined;
      let amount: number | undefined;
      let ref: string | undefined;

      for (const tok of args) {
        if (tok.kind !== "word") {
          return { ok: false, error: "scroll arguments must be bare words" };
        }
        const lower = tok.value.toLowerCase();
        if (lower === "up" || lower === "down" || lower === "top" || lower === "bottom") {
          if (direction) return { ok: false, error: "duplicate scroll direction" };
          direction = lower;
        } else if (LIVE_REF_RE.test(tok.value)) {
          if (ref) return { ok: false, error: "duplicate scroll ref" };
          ref = tok.value;
        } else if (/^\d+$/.test(tok.value)) {
          if (amount !== undefined) return { ok: false, error: "duplicate scroll amount" };
          const n = Number(tok.value);
          if (!Number.isSafeInteger(n) || n <= 0 || n > 10_000) {
            return { ok: false, error: "scroll amount must be between 1 and 10000" };
          }
          amount = n;
        } else {
          return { ok: false, error: `invalid scroll argument: ${tok.value}` };
        }
      }

      if (!direction) {
        return { ok: false, error: "scroll requires a direction: up, down, top, or bottom" };
      }
      if ((direction === "top" || direction === "bottom") && amount !== undefined) {
        return { ok: false, error: `scroll ${direction} does not accept an amount` };
      }

      return {
        ok: true,
        command: {
          kind: "action",
          action: "scroll",
          direction,
          ...(amount !== undefined ? { amount } : {}),
          ...(ref !== undefined ? { ref } : {}),
        },
      };
    }

    case "wait": {
      if (args.length === 1 && args[0]?.kind === "word" && args[0].value.toLowerCase() === "settled") {
        return { ok: true, command: { kind: "action", action: "wait", mode: "settled" } };
      }
      if (args.length === 1 && args[0]?.kind === "string" && args[0].value.trim().length > 0) {
        return { ok: true, command: { kind: "action", action: "wait", mode: "text", text: args[0].value } };
      }
      if (args.length === 2 && args[0]?.kind === "word" && args[0].value.toLowerCase() === "gone") {
        const target = parseTargetToken(args[1]);
        if (!target) {
          return { ok: false, error: 'wait gone requires a target ref or @"Label"' };
        }
        return { ok: true, command: { kind: "action", action: "wait", mode: "gone", target } };
      }
      return { ok: false, error: 'invalid wait syntax: use wait "text", wait gone e12, or wait settled' };
    }

    case "handoff": {
      if (args.length !== 1 || args[0]?.kind !== "string" || args[0].value.trim().length === 0) {
        return { ok: false, error: 'handoff requires a non-empty quoted reason: handoff "reason"' };
      }
      return { ok: true, command: { kind: "handoff", reason: args[0].value.trim() } };
    }

    case "done": {
      if (args.length !== 1 || args[0]?.kind !== "string" || args[0].value.trim().length === 0) {
        return { ok: false, error: 'done requires a non-empty quoted summary: done "summary"' };
      }
      return { ok: true, command: { kind: "done", summary: args[0].value.trim() } };
    }

    default:
      return { ok: false, error: `unknown DSL verb: ${verbToken.value}` };
  }
}

function normalizeLabel(value: string): string {
  return value.trim().toLowerCase();
}

function extractElementTexts(el: SnapshotElement): string[] {
  const fields = [el.name, el.label, el.placeholder];
  const result: string[] = [];
  for (const field of fields) {
    if (typeof field === "string" && field.trim().length > 0) {
      result.push(field.trim());
    }
  }
  return result;
}

export function findSnapshotElement(
  refOrLabel: string | DslTarget,
  elements?: readonly SnapshotElement[],
): SnapshotElement | undefined {
  if (!elements || elements.length === 0) return undefined;

  let ref: string | undefined;
  let label: string | undefined;

  if (typeof refOrLabel === "string") {
    const trimmed = refOrLabel.trim();
    if (LIVE_REF_RE.test(trimmed)) {
      ref = trimmed;
    } else if (trimmed.startsWith('@"') && trimmed.endsWith('"') && trimmed.length >= 4) {
      label = trimmed.slice(2, -1);
    } else {
      label = trimmed;
    }
  } else if ("ref" in refOrLabel) {
    ref = refOrLabel.ref;
  } else {
    label = refOrLabel.label;
  }

  if (ref) {
    return elements.find((el) => el.ref === ref);
  }

  if (!label) return undefined;
  const needle = normalizeLabel(label);
  if (needle.length === 0) return undefined;

  // Pass 1: exact case-insensitive match on name, label, or placeholder
  for (const el of elements) {
    for (const candidate of extractElementTexts(el)) {
      if (normalizeLabel(candidate) === needle) {
        return el;
      }
    }
  }

  // Pass 2: substring match (prefer shortest candidate for highest specificity)
  let best: SnapshotElement | undefined;
  let bestLen = Number.POSITIVE_INFINITY;
  for (const el of elements) {
    for (const candidate of extractElementTexts(el)) {
      const normalized = normalizeLabel(candidate);
      if (normalized.includes(needle) && normalized.length < bestLen) {
        best = el;
        bestLen = normalized.length;
      }
    }
  }

  return best;
}

export function resolveTarget(
  refOrLabel: string | DslTarget,
  elements?: readonly SnapshotElement[],
): { ref: string } | { target: Target } {
  if (typeof refOrLabel === "string") {
    const trimmed = refOrLabel.trim();
    if (LIVE_REF_RE.test(trimmed)) {
      return { ref: trimmed };
    }
    const unwrapped =
      trimmed.startsWith('@"') && trimmed.endsWith('"') && trimmed.length >= 4
        ? trimmed.slice(2, -1)
        : trimmed;
    return resolveTarget({ label: unwrapped }, elements);
  }

  if ("ref" in refOrLabel) {
    return { ref: refOrLabel.ref };
  }

  const matched = findSnapshotElement(refOrLabel, elements);
  if (matched && typeof matched.ref === "string" && LIVE_REF_RE.test(matched.ref)) {
    return { ref: matched.ref };
  }

  const label = refOrLabel.label;
  return {
    target: {
      locators: [{ text: label }, { label }, { placeholder: label }],
    },
  };
}

export function dslCommandToLiveAction(
  command: ParsedDslAction,
  elements?: readonly SnapshotElement[],
): LiveAction {
  switch (command.action) {
    case "goto":
      return { op: "goto", url: command.url };
    case "click":
      return { op: "click", ...resolveTarget(command.target, elements) };
    case "fill":
      return { op: "fill", ...resolveTarget(command.target, elements), value: command.value };
    case "select":
      return { op: "select", ...resolveTarget(command.target, elements), value: command.value };
    case "press":
      return {
        op: "press",
        key: command.key,
        ...(command.target ? resolveTarget(command.target, elements) : {}),
      };
    case "scroll":
      return {
        op: "scroll",
        direction: command.direction,
        ...(command.amount !== undefined ? { amount: command.amount } : {}),
        ...(command.ref !== undefined ? { ref: command.ref } : {}),
      };
    case "wait":
      if (command.mode === "settled") {
        return { op: "waitFor", settled: true };
      }
      if (command.mode === "text") {
        return { op: "waitFor", text: command.text };
      }
      return { op: "waitFor", gone: true, ...resolveTarget(command.target, elements) };
  }
}

export class StreamDivergenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StreamDivergenceError";
  }
}

/**
 * Freefall-style stream retry guard: tracks emitted text and attempt number,
 * drops duplicate prefix chunks on retries, rejects diverged retries, and
 * ensures every newline-terminated line is emitted at most once.
 */
export class StreamGuard {
  private currentAttempt = 0;
  private emittedText = "";
  private retryCursor = 0;
  private replaying = false;

  get emittedLength(): number {
    return this.emittedText.length;
  }

  get attempt(): number {
    return this.currentAttempt;
  }

  reset(): void {
    this.currentAttempt = 0;
    this.emittedText = "";
    this.retryCursor = 0;
    this.replaying = false;
  }

  push(chunk: string, attempt = this.currentAttempt): string {
    if (chunk.length === 0) return "";

    if (attempt < this.currentAttempt) {
      // Stale attempt chunk: drop silently.
      return "";
    }

    if (attempt > this.currentAttempt) {
      this.currentAttempt = attempt;
      this.retryCursor = 0;
      this.replaying = this.emittedText.length > 0;
    }

    if (!this.replaying) {
      this.emittedText += chunk;
      return chunk;
    }

    // Replaying a retry attempt: verify overlap matches already-emitted text.
    const remainingOverlap = this.emittedText.length - this.retryCursor;
    const overlapLen = Math.min(chunk.length, remainingOverlap);
    const expected = this.emittedText.slice(this.retryCursor, this.retryCursor + overlapLen);
    const actual = chunk.slice(0, overlapLen);

    if (actual !== expected) {
      throw new StreamDivergenceError(
        `Stream retry attempt ${attempt} diverged at offset ${this.retryCursor}`,
      );
    }

    this.retryCursor += overlapLen;
    if (this.retryCursor >= this.emittedText.length) {
      this.replaying = false;
    }

    if (chunk.length <= overlapLen) {
      return "";
    }

    const freshSuffix = chunk.slice(overlapLen);
    this.emittedText += freshSuffix;
    return freshSuffix;
  }
}

/**
 * Incremental streaming line parser backed by StreamGuard.
 * Yields complete trimmed non-empty lines immediately on `\n`.
 */
export class LineStreamParser {
  private buffer = "";
  readonly guard: StreamGuard;

  constructor(guard?: StreamGuard) {
    this.guard = guard ?? new StreamGuard();
  }

  feed(delta: string, attempt?: number): string[] {
    const accepted = this.guard.push(delta, attempt);
    if (accepted.length === 0) return [];

    this.buffer += accepted;
    const lines: string[] = [];

    let nlIndex = this.buffer.indexOf("\n");
    while (nlIndex !== -1) {
      const raw = this.buffer.slice(0, nlIndex).replace(/\r$/, "").trim();
      this.buffer = this.buffer.slice(nlIndex + 1);
      if (raw.length > 0) {
        lines.push(raw);
      }
      nlIndex = this.buffer.indexOf("\n");
    }

    return lines;
  }

  flush(): string[] {
    const remainder = this.buffer.replace(/\r$/, "").trim();
    this.buffer = "";
    return remainder.length > 0 ? [remainder] : [];
  }
}
