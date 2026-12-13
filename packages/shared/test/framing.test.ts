import { describe, expect, it } from "vitest";
import {
  FramingError,
  LineDecoder,
  MAX_HOST_TO_BROWSER_BYTES,
  NativeMessageDecoder,
  encodeLine,
  encodeNativeMessage,
} from "../src/index.js";

const bytes = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};

describe("native messaging framing", () => {
  it("prefixes the UTF-8 JSON with its byte length as a little-endian uint32", () => {
    const frame = encodeNativeMessage({ a: "é" });
    const json = new TextEncoder().encode('{"a":"é"}');
    expect(new DataView(frame.buffer).getUint32(0, true)).toBe(json.length);
    expect(frame.subarray(4)).toEqual(json);
  });

  it("refuses to encode a message over the 1 MB host-to-browser limit", () => {
    expect(() => encodeNativeMessage("x".repeat(MAX_HOST_TO_BROWSER_BYTES))).toThrow(FramingError);
  });

  it("decodes several messages from one chunk", () => {
    const decoder = new NativeMessageDecoder();
    expect(decoder.push(bytes(encodeNativeMessage({ n: 1 }), encodeNativeMessage([2])))).toEqual([{ n: 1 }, [2]]);
  });

  it("decodes a message split byte by byte, including inside the length prefix", () => {
    const decoder = new NativeMessageDecoder();
    const frame = encodeNativeMessage({ text: "hola ñandú" });
    const out: unknown[] = [];
    for (const b of frame) out.push(...decoder.push(Uint8Array.of(b)));
    expect(out).toEqual([{ text: "hola ñandú" }]);
  });

  it("rejects a declared length above the decoder limit before buffering it", () => {
    const decoder = new NativeMessageDecoder(16);
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, 17, true);
    expect(() => decoder.push(header)).toThrow(FramingError);
  });

  it("rejects a frame whose body is not JSON", () => {
    const decoder = new NativeMessageDecoder();
    const body = new TextEncoder().encode("{nope");
    const header = new Uint8Array(4);
    new DataView(header.buffer).setUint32(0, body.length, true);
    expect(() => decoder.push(bytes(header, body))).toThrow(FramingError);
  });
});

describe("NDJSON lines", () => {
  it("encodes one JSON value per line", () => {
    expect(encodeLine({ id: "1" })).toBe('{"id":"1"}\n');
  });

  it("decodes lines split across chunks, including a split multi-byte character", () => {
    const decoder = new LineDecoder();
    const data = new TextEncoder().encode('{"a":"ñ"}\n{"b":2}\n{"c"');
    const cut = data.indexOf(0xc3) + 1; // inside "ñ"
    expect(decoder.push(data.subarray(0, cut))).toEqual([]);
    expect(decoder.push(data.subarray(cut))).toEqual([{ a: "ñ" }, { b: 2 }]);
    expect(decoder.push(":3}\n")).toEqual([{ c: 3 }]);
  });

  it("ignores blank lines", () => {
    expect(new LineDecoder().push('\n  \n{"x":1}\n')).toEqual([{ x: 1 }]);
  });

  it("rejects a line that is not JSON", () => {
    expect(() => new LineDecoder().push("hello\n")).toThrow(FramingError);
  });

  it("rejects an unterminated line longer than the limit", () => {
    const decoder = new LineDecoder(8);
    expect(() => decoder.push("123456789")).toThrow(FramingError);
  });
});
