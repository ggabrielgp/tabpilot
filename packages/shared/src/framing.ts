/**
 * Wire codecs for the bridge:
 * - Native messaging (host <-> browser): 4-byte length prefix in native byte
 *   order (little-endian on the platforms we target) + UTF-8 JSON.
 * - NDJSON (MCP server <-> host over the Unix socket): one JSON value per line.
 *
 * Plain Uint8Array/TextEncoder so the same code runs in Node and the browser.
 */

/** Firefox and Chromium reject host-to-browser messages above 1 MB. */
export const MAX_HOST_TO_BROWSER_BYTES = 1024 * 1024;
/** Our own cap on browser-to-host messages (the browser allows up to 4 GB). */
export const MAX_BROWSER_TO_HOST_BYTES = 64 * 1024 * 1024;
/** Cap on one NDJSON line from a socket client. */
export const MAX_LINE_BYTES = 1024 * 1024;

export class FramingError extends Error {
  override name = "FramingError";
}

const encoder = new TextEncoder();

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FramingError(`${what} is not valid JSON`);
  }
}

export function encodeNativeMessage(value: unknown, maxBytes = MAX_HOST_TO_BROWSER_BYTES): Uint8Array {
  const body = encoder.encode(JSON.stringify(value));
  if (body.length > maxBytes) {
    throw new FramingError(`native message of ${body.length} bytes exceeds the ${maxBytes}-byte limit`);
  }
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length, true);
  frame.set(body, 4);
  return frame;
}

export class NativeMessageDecoder {
  private buffer = new Uint8Array(0);
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(private readonly maxBytes = MAX_BROWSER_TO_HOST_BYTES) {}

  /** Feeds bytes and returns every complete message; throws FramingError on bad input. */
  push(chunk: Uint8Array): unknown[] {
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer);
    merged.set(chunk, this.buffer.length);

    const messages: unknown[] = [];
    let offset = 0;
    while (merged.length - offset >= 4) {
      const length = new DataView(merged.buffer, offset, 4).getUint32(0, true);
      if (length > this.maxBytes) {
        throw new FramingError(`native message of ${length} bytes exceeds the ${this.maxBytes}-byte limit`);
      }
      if (merged.length - offset - 4 < length) break;
      const body = merged.subarray(offset + 4, offset + 4 + length);
      let text: string;
      try {
        text = this.decoder.decode(body);
      } catch {
        throw new FramingError("native message is not valid UTF-8");
      }
      messages.push(parseJson(text, "native message"));
      offset += 4 + length;
    }
    this.buffer = merged.slice(offset);
    return messages;
  }
}

export function encodeLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

export class LineDecoder {
  private pending = "";
  private readonly decoder = new TextDecoder("utf-8");

  constructor(private readonly maxLineBytes = MAX_LINE_BYTES) {}

  /** Feeds bytes or text and returns every complete non-blank line parsed as JSON. */
  push(chunk: Uint8Array | string): unknown[] {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    const lines = this.pending.split("\n");
    this.pending = lines.pop()!;
    if (encoder.encode(this.pending).length > this.maxLineBytes) {
      throw new FramingError(`line exceeds the ${this.maxLineBytes}-byte limit`);
    }
    return lines.filter((line) => line.trim() !== "").map((line) => parseJson(line, "line"));
  }
}
