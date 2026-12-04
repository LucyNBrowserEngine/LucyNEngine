// Tests for the WABinary decoder. Uses a tiny encoder so the fixtures are built
// from the same token tables instead of hand-copied hex dumps.
//
//   bun test morefeatures/wadecoder

import { describe, expect, test } from "bun:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import {
  TAGS,
  TOKEN_MAP,
  countNodes,
  decodeFrame,
  decodeNode,
  formatNode,
  nodeToJson,
  toBytes,
} from "./wabinary.js";

/* ------------------------------------------------------------ test encoder */

const encoder = new TextEncoder();

function u8(...parts) {
  const flat = [];
  for (const part of parts.flat(Infinity)) {
    if (part instanceof Uint8Array) flat.push(...part);
    else flat.push(part & 0xff);
  }
  return new Uint8Array(flat);
}

function encString(value) {
  const token = TOKEN_MAP[value];
  if (token) {
    return token.dict === undefined ? u8(token.index) : u8(TAGS.DICTIONARY_0 + token.dict, token.index);
  }
  const bytes = encoder.encode(value);
  if (bytes.length < 256) return u8(TAGS.BINARY_8, bytes.length, bytes);
  if (bytes.length < 1 << 20) {
    return u8(TAGS.BINARY_20, (bytes.length >> 16) & 0x0f, (bytes.length >> 8) & 0xff, bytes.length & 0xff, bytes);
  }
  return u8(
    TAGS.BINARY_32,
    (bytes.length >>> 24) & 0xff,
    (bytes.length >> 16) & 0xff,
    (bytes.length >> 8) & 0xff,
    bytes.length & 0xff,
    bytes,
  );
}

function encList(items) {
  const head = items.length < 256 ? u8(TAGS.LIST_8, items.length) : u8(TAGS.LIST_16, items.length >> 8, items.length & 0xff);
  return u8(head, ...items);
}

function encNode(node) {
  const parts = [encString(node.tag)];
  for (const [key, value] of Object.entries(node.attrs || {})) parts.push(encString(key), encString(value));
  if (node.content !== undefined) {
    if (Array.isArray(node.content)) parts.push(encList(node.content.map(encNode)));
    else if (node.content instanceof Uint8Array) parts.push(u8(TAGS.BINARY_8, node.content.length, node.content));
    else parts.push(encString(node.content));
  }
  return encList(parts);
}

function encNibble(value) {
  const char = (c) => {
    if (c >= "0" && c <= "9") return Number(c);
    if (c === "-") return 10;
    if (c === ".") return 11;
    throw new Error(`not a nibble: ${c}`);
  };
  const odd = value.length % 2 === 1;
  const bytes = [];
  for (let i = 0; i < value.length; i += 2) {
    const hi = char(value[i]);
    const lo = i + 1 < value.length ? char(value[i + 1]) : 15;
    bytes.push((hi << 4) | lo);
  }
  return u8(TAGS.NIBBLE_8, bytes.length | (odd ? 0x80 : 0), bytes);
}

function encHex(value) {
  const bytes = [];
  const odd = value.length % 2 === 1;
  for (let i = 0; i < value.length; i += 2) {
    const hi = parseInt(value[i], 16);
    const lo = i + 1 < value.length ? parseInt(value[i + 1], 16) : 15;
    bytes.push((hi << 4) | lo);
  }
  return u8(TAGS.HEX_8, bytes.length | (odd ? 0x80 : 0), bytes);
}

function encJid(user, server) {
  // readJidPair reads two complete strings (not length-prefixed values).
  return u8(TAGS.JID_PAIR, encString(user), encString(server));
}

/* -------------------------------------------------------------------- tests */

describe("WABinary decoder", () => {
  test("decodes a token-only iq node", async () => {
    const bytes = encNode({
      tag: "iq",
      attrs: { type: "get", id: "1", to: "s.whatsapp.net" },
    });
    const frame = await decodeFrame(u8(0x00, bytes));
    expect(frame.compressed).toBe(false);
    expect(frame.node.tag).toBe("iq");
    expect(frame.node.attrs).toEqual({ type: "get", id: "1", to: "s.whatsapp.net" });
    expect(frame.node.content).toBeUndefined();
    expect(formatNode(frame.node)).toBe('<iq type="get" id="1" to="s.whatsapp.net"/>');
  });

  test("decodes nested child nodes and text content", async () => {
    const bytes = encNode({
      tag: "message",
      attrs: { to: "s.whatsapp.net", type: "text" },
      content: [{ tag: "body", content: "hello from the wire" }],
    });
    const { node } = await decodeFrame(bytes); // no flag byte: direct fallback
    expect(Array.isArray(node.content)).toBe(true);
    expect(node.content[0].tag).toBe("body");
    // BINARY_8 content stays raw bytes (exactly like Baileys); a token string
    // such as "true" comes back as a string instead.
    expect(new TextDecoder().decode(node.content[0].content)).toBe("hello from the wire");
    expect(countNodes(node)).toBe(2);
    expect(formatNode(node)).toContain("<body>hello from the wire</body>");

    const tokenContent = await decodeFrame(encNode({ tag: "receipt", attrs: {}, content: "true" }));
    expect(tokenContent.node.content).toBe("true");
  });

  test("decodes JID pairs, packed nibble and hex strings", async () => {
    // Build a node whose attributes exercise the three special string forms.
    const node = {
      tag: "iq",
      attrs: {},
    };
    const parts = [encString("iq")];
    parts.push(encString("to"), encJid("15551234567", "s.whatsapp.net"));
    parts.push(encString("id"), encNibble("1234567890-."));
    parts.push(encString("hash"), encHex("A1B2C3D4E5"));
    const bytes = encList(parts);
    const decoded = await decodeFrame(bytes);
    expect(decoded.node.attrs.to).toBe("15551234567@s.whatsapp.net");
    expect(decoded.node.attrs.id).toBe("1234567890-.");
    expect(decoded.node.attrs.hash).toBe("A1B2C3D4E5");
  });

  test("keeps binary content as bytes and exposes it in JSON", async () => {
    const payload = new Uint8Array([0x00, 0xff, 0x10, 0x42]);
    const bytes = encNode({ tag: "enc", content: payload });
    const { node } = await decodeFrame(bytes);
    expect(node.content).toBeInstanceOf(Uint8Array);
    expect([...node.content]).toEqual([0x00, 0xff, 0x10, 0x42]);
    const json = nodeToJson(node);
    expect(json.content.bytes).toBe(4);
    expect(json.content.hex).toBe("00 ff 10 42");
  });

  test("inflates a raw-deflate frame behind the 0x02 flag (what WhatsApp sends)", async () => {
    const bytes = encNode({ tag: "success", attrs: { id: "7" } });
    const frame = u8(0x02, deflateRawSync(bytes));
    expect(frame[1]).not.toBe(0x78); // raw deflate has no zlib header
    const decoded = await decodeFrame(frame);
    expect(decoded.compressed).toBe(true);
    expect(decoded.node.tag).toBe("success");
    expect(decoded.node.attrs.id).toBe("7");
  });

  test("still inflates a zlib-wrapped frame behind the 0x02 flag", async () => {
    const bytes = encNode({ tag: "success", attrs: { id: "7" } });
    const frame = u8(0x02, deflateSync(bytes));
    const decoded = await decodeFrame(frame);
    expect(decoded.compressed).toBe(true);
    expect(decoded.node.tag).toBe("success");
    expect(decoded.node.attrs.id).toBe("7");
  });

  test("accepts hex, spaced hex and base64 input", async () => {
    const bytes = encNode({ tag: "ping" });
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect((await decodeFrame(hex, { encoding: "hex" })).node.tag).toBe("ping");
    const spaced = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    expect((await decodeFrame(spaced)).node.tag).toBe("ping");
    const b64 = Buffer.from(bytes).toString("base64");
    expect((await decodeFrame(b64, { encoding: "base64" })).node.tag).toBe("ping");
  });

  test("reads a captured binary preview", async () => {
    const bytes = encNode({ tag: "ack", attrs: { id: "9" } });
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const captured = `[binary ${bytes.length} bytes] ${hex}`;
    const decoded = await decodeFrame(captured);
    expect(decoded.node.tag).toBe("ack");
  });

  test("reports a useful error for truncated frames", async () => {
    const bytes = encNode({ tag: "iq", attrs: { id: "1", to: "s.whatsapp.net" } });
    await expect(decodeFrame(bytes.subarray(0, 3))).rejects.toThrow(/end of stream|invalid/);
  });

  test("does not lose the caller's offset", () => {
    const bytes = encNode({ tag: "iq" });
    const indexRef = { index: 0 };
    expect(decodeNode(bytes, indexRef).tag).toBe("iq");
    expect(indexRef.index).toBe(bytes.length);
  });

  test("toBytes handles ArrayBuffer and Uint8Array views", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect([...toBytes(bytes)]).toEqual([1, 2, 3]);
    expect([...toBytes(bytes.buffer)]).toEqual([1, 2, 3]);
  });
});
