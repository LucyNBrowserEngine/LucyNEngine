// WhatsApp binary-XML ("WABinary") decoder.
//
// WhatsApp Web does not send XML over its socket. Nodes are packed into a
// tokenised binary stream: a dictionary of single- and double-byte tokens for
// common tag/attribute names, length-prefixed byte strings for everything else,
// packed nibble/hex strings for digits and ids, JID pairs, and nested lists.
// Frames may also be zlib-compressed behind a flag byte.
//
// The wire format is implemented from the public Baileys decoder
// (WhiskeySockets/Baileys, MIT) and its token tables in ./tokens.js.
//
// This module is deliberately dependency-free and runs in a browser, Bun or
// Node 18+: nothing here is WhatsApp-specific application logic, just the
// format, so it can decode any LucyN-captured binary frame.

import { TAGS, SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS, TOKEN_MAP } from "./tokens.js";

export { TAGS, SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS, TOKEN_MAP };

const utf8 = new TextDecoder("utf-8", { fatal: false });
const utf8Encoder = new TextEncoder();

export class WABinaryError extends Error {
  constructor(message, offset) {
    super(message);
    this.name = "WABinaryError";
    this.offset = offset;
  }
}

/* ------------------------------------------------------------------ bytes */

function fromBase64(text) {
  const clean = text
    .replace(/^data:[^,]*,/, "")
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  const padded = clean + "=".repeat((4 - (clean.length % 4)) % 4);
  if (typeof atob === "function") {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  }
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(padded, "base64"));
  throw new WABinaryError("no base64 decoder in this environment");
}

function fromHex(text) {
  const clean = text.replace(/0x/gi, "").replace(/[^0-9a-f]/gi, "");
  if (clean.length % 2 !== 0) throw new WABinaryError("hex input has an odd number of digits");
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/**
 * Turn whatever the capture or the user supplied into bytes.
 * A captured binary frame looks like "[binary 812 bytes] 00 01 0a ...";
 * the bracket prefix is ignored and the hex preview is used.
 *
 * encoding: "auto" | "hex" | "base64" | "text" | "latin1"
 */
export function toBytes(input, encoding = "auto") {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input !== "string") throw new WABinaryError("expected bytes, hex, base64 or text");

  let text = input.trim();
  if (!text) throw new WABinaryError("empty input");

  // "[binary 812 bytes] 00 01 ..." / "[binary 812 bytes] trunca..."
  const preview = text.match(/^\[binary\s+\d+\s+bytes\]\s*([\s\S]*)$/i);
  if (preview) {
    text = preview[1].trim();
    if (!text) throw new WABinaryError("the capture only has a byte count, no frame bytes");
    if (encoding === "auto") encoding = "hex";
  }
  const labelled = text.match(/^(?:hex|base64|b64)\s*:\s*([\s\S]*)$/i);
  if (labelled) {
    encoding = labelled[1].length !== text.length && /^b/i.test(text) ? "base64" : "hex";
    if (/^base64\s*:/i.test(text)) encoding = "base64";
    text = labelled[1].trim();
  }

  if (encoding === "hex") return fromHex(text);
  if (encoding === "base64") return fromBase64(text);
  if (encoding === "text" || encoding === "latin1") return utf8Encoder.encode(text);

  // auto: obvious hex first, then base64, then raw text.
  const hexish = /^(?:0x)?[0-9a-fA-F\s,:-]+$/.test(text) && text.replace(/[^0-9a-fA-F]/g, "").length >= 2;
  if (hexish && text.replace(/[^0-9a-fA-F]/g, "").length % 2 === 0) {
    try {
      return fromHex(text);
    } catch {
      // fall through
    }
  }
  if (/^[A-Za-z0-9+/=_\-\s]+$/.test(text) && text.replace(/\s+/g, "").length % 4 === 0) {
    try {
      const decoded = fromBase64(text);
      if (decoded.length) return decoded;
    } catch {
      // fall through
    }
  }
  return utf8Encoder.encode(text);
}

/* ----------------------------------------------------------------- reader */

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  remaining() {
    return this.bytes.length - this.pos;
  }

  eos(n) {
    if (this.pos + n > this.bytes.length) {
      throw new WABinaryError(
        `end of stream: wanted ${n} byte(s) at offset ${this.pos}, ${this.remaining()} left`,
        this.pos,
      );
    }
  }

  byte() {
    this.eos(1);
    return this.bytes[this.pos++];
  }

  take(n) {
    this.eos(n);
    const slice = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }

  int(n) {
    this.eos(n);
    let value = 0;
    for (let i = 0; i < n; i++) value = value * 256 + this.bytes[this.pos++];
    return value;
  }

  int20() {
    this.eos(3);
    return ((this.bytes[this.pos++] & 0x0f) << 16) + (this.bytes[this.pos++] << 8) + this.bytes[this.pos++];
  }
}

/* ---------------------------------------------------------------- tokens */

function doubleToken(dict, index) {
  const table = DOUBLE_BYTE_TOKENS[dict];
  if (!table) throw new WABinaryError(`invalid double-byte dictionary ${dict}`);
  const value = table[index];
  if (typeof value === "undefined") throw new WABinaryError(`invalid double-byte token ${dict}:${index}`);
  return value;
}

function nibbleChar(value) {
  if (value >= 0 && value <= 9) return String(value);
  if (value === 10) return "-";
  if (value === 11) return ".";
  if (value === 15) return "\0";
  throw new WABinaryError(`invalid nibble ${value}`);
}

function hexChar(value) {
  if (value >= 0 && value < 16) return value < 10 ? String(value) : String.fromCharCode(65 + value - 10);
  throw new WABinaryError(`invalid hex nibble ${value}`);
}

function readPacked(reader, tag) {
  const start = reader.byte();
  let value = "";
  const count = start & 0x7f;
  for (let i = 0; i < count; i++) {
    const byte = reader.byte();
    value += tag === TAGS.NIBBLE_8 ? nibbleChar((byte & 0xf0) >> 4) : hexChar((byte & 0xf0) >> 4);
    value += tag === TAGS.NIBBLE_8 ? nibbleChar(byte & 0x0f) : hexChar(byte & 0x0f);
  }
  if (start >> 7 !== 0) value = value.slice(0, -1);
  return value;
}

function readJidPair(reader) {
  const user = readString(reader, reader.byte());
  const server = readString(reader, reader.byte());
  if (!server) throw new WABinaryError("invalid JID pair: missing server");
  return `${user || ""}@${server}`;
}

const DOMAIN_SERVERS = { 0: "s.whatsapp.net", 1: "lid", 2: "hosted", 3: "hosted.lid" };

function readAdJid(reader) {
  const domainType = reader.byte();
  const device = reader.byte();
  const user = readString(reader, reader.byte());
  const server = DOMAIN_SERVERS[domainType] || "s.whatsapp.net";
  return `${user || ""}:${device}@${server}`;
}

function readFbJid(reader) {
  const user = readString(reader, reader.byte());
  const device = reader.int(2);
  const server = readString(reader, reader.byte());
  return `${user}:${device}@${server}`;
}

function readInteropJid(reader) {
  const user = readString(reader, reader.byte());
  const device = reader.int(2);
  const integrator = reader.int(2);
  const before = reader.pos;
  let server = "interop";
  try {
    server = readString(reader, reader.byte());
  } catch {
    reader.pos = before;
  }
  return `${integrator}-${user}:${device}@${server}`;
}

export function readString(reader, tag) {
  if (tag >= 1 && tag < SINGLE_BYTE_TOKENS.length) return SINGLE_BYTE_TOKENS[tag] || "";
  switch (tag) {
    case TAGS.DICTIONARY_0:
    case TAGS.DICTIONARY_1:
    case TAGS.DICTIONARY_2:
    case TAGS.DICTIONARY_3:
      return doubleToken(tag - TAGS.DICTIONARY_0, reader.byte());
    case TAGS.LIST_EMPTY:
      return "";
    case TAGS.BINARY_8:
      return utf8.decode(reader.take(reader.byte()));
    case TAGS.BINARY_20:
      return utf8.decode(reader.take(reader.int20()));
    case TAGS.BINARY_32:
      return utf8.decode(reader.take(reader.int(4)));
    case TAGS.JID_PAIR:
      return readJidPair(reader);
    case TAGS.AD_JID:
      return readAdJid(reader);
    case TAGS.FB_JID:
      return readFbJid(reader);
    case TAGS.INTEROP_JID:
      return readInteropJid(reader);
    case TAGS.NIBBLE_8:
    case TAGS.HEX_8:
      return readPacked(reader, tag);
    default:
      throw new WABinaryError(`invalid string tag ${tag} at offset ${reader.pos - 1}`, reader.pos - 1);
  }
}

function isListTag(tag) {
  return tag === TAGS.LIST_EMPTY || tag === TAGS.LIST_8 || tag === TAGS.LIST_16;
}

function readListSize(reader, tag) {
  if (tag === TAGS.LIST_EMPTY) return 0;
  if (tag === TAGS.LIST_8) return reader.byte();
  if (tag === TAGS.LIST_16) return reader.int(2);
  throw new WABinaryError(`invalid list tag ${tag}`);
}

/* ------------------------------------------------------------------ node */

/**
 * Decode one node from already-decompressed bytes.
 * Returns { tag, attrs, content } where content is undefined, a string,
 * a Uint8Array (binary payload) or an array of child nodes.
 */
export function decodeNode(bytes, indexRef = { index: 0 }) {
  const reader = {
    bytes,
    get pos() {
      return indexRef.index;
    },
    set pos(value) {
      indexRef.index = value;
    },
  };
  // Reuse the Reader methods without copying the buffer.
  Object.setPrototypeOf(reader, Reader.prototype);
  return readNode(reader);
}

function readNode(reader) {
  const listTag = reader.byte();
  const size = readListSize(reader, listTag);
  if (!size) throw new WABinaryError("invalid node: empty list", reader.pos);
  const tag = readString(reader, reader.byte());
  if (!tag) throw new WABinaryError("invalid node: empty tag", reader.pos);

  const attrs = {};
  const attrCount = (size - 1) >> 1;
  for (let i = 0; i < attrCount; i++) {
    const key = readString(reader, reader.byte());
    const value = readString(reader, reader.byte());
    attrs[key] = value;
  }

  let content;
  if (size % 2 === 0) {
    const contentTag = reader.byte();
    if (isListTag(contentTag)) {
      const count = readListSize(reader, contentTag);
      const children = [];
      for (let i = 0; i < count; i++) children.push(readNode(reader));
      content = children;
    } else if (contentTag === TAGS.BINARY_8) {
      content = reader.take(reader.byte());
    } else if (contentTag === TAGS.BINARY_20) {
      content = reader.take(reader.int20());
    } else if (contentTag === TAGS.BINARY_32) {
      content = reader.take(reader.int(4));
    } else {
      content = readString(reader, contentTag);
    }
  }

  return { tag, attrs, content };
}

/* ----------------------------------------------------------------- frame */

// WhatsApp deflates the body with RAW deflate (no zlib header), which is why a
// real frame after the 0x02 flag starts with the deflate stream, not 0x78 0x9c.
// A zlib-wrapped body is accepted too, so older captures keep decoding.
async function inflateDeflate(bytes) {
  const errors = [];
  if (typeof DecompressionStream === "function") {
    for (const format of ["deflate-raw", "deflate"]) {
      try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (typeof require === "function") {
    // Bun/Node fallback; never reached in a browser.
    const zlib = require("node:zlib");
    for (const inflate of [zlib.inflateRawSync, zlib.inflateSync]) {
      try {
        return new Uint8Array(inflate(bytes));
      } catch (error) {
        errors.push(error);
      }
    }
  }
  const last = errors[errors.length - 1];
  throw last instanceof Error ? last : new WABinaryError("this environment cannot inflate deflated frames");
}

/**
 * Decode one WhatsApp frame. Handles the flag byte WhatsApp prefixes to a
 * frame (0x00 = plain, 0x02 = deflate) and, when the caller pasted a raw
 * node with no flag, falls back to decoding it directly.
 *
 * opts.encoding: "auto" | "hex" | "base64" | "text" (see toBytes)
 */
export async function decodeFrame(input, opts = {}) {
  const bytes = toBytes(input, opts.encoding || "auto");
  if (!bytes.length) throw new WABinaryError("empty frame");

  const first = bytes[0];
  const attempts = [];

  if ((first & 2) !== 0) {
    try {
      const body = await inflateDeflate(bytes.subarray(1));
      const indexRef = { index: 0 };
      const node = decodeNode(body, indexRef);
      return { node, compressed: true, bytes: body.length, frameBytes: bytes.length };
    } catch (error) {
      attempts.push(error);
    }
  }

  const candidates = [];
  if (first === 0) candidates.push(bytes.subarray(1));
  candidates.push(bytes);
  // A raw node pasted together with a 0x00 prefix that also decodes directly.
  if (first !== 0) candidates.push(bytes.subarray(1));

  for (const candidate of candidates) {
    if (!candidate.length) continue;
    try {
      const indexRef = { index: 0 };
      const node = decodeNode(candidate, indexRef);
      return { node, compressed: false, bytes: candidate.length, frameBytes: bytes.length };
    } catch (error) {
      attempts.push(error);
    }
  }

  const last = attempts[attempts.length - 1];
  throw last instanceof Error ? last : new WABinaryError("could not decode this frame");
}

/* ------------------------------------------------------------- formatting */

export function countNodes(node) {
  let total = 1;
  if (Array.isArray(node.content)) for (const child of node.content) total += countNodes(child);
  return total;
}

function escapeXml(text) {
  return String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

function printable(bytes) {
  let text;
  try {
    text = utf8.decode(bytes);
  } catch {
    return null;
  }
  if (!text.length) return "";
  const bad = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/);
  return bad ? null : text;
}

export function bytesToHex(bytes, max = 64) {
  const shown = bytes.subarray(0, max);
  let out = "";
  for (const byte of shown) out += (byte < 16 ? "0" : "") + byte.toString(16) + " ";
  return out.trim() + (bytes.length > max ? ` … (${bytes.length} bytes)` : "");
}

export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  if (typeof btoa === "function") return btoa(binary);
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  return "";
}

/** Pretty-print a node as XML-ish text, which is how the protocol reads. */
export function formatNode(node, indent = "  ") {
  const attrs = Object.entries(node.attrs || {})
    .map(([key, value]) => ` ${key}="${escapeXml(value)}"`)
    .join("");

  if (Array.isArray(node.content)) {
    if (!node.content.length) return `<${node.tag}${attrs}/>`;
    const inner = node.content.map((child) => indent + formatNode(child, indent).replace(/\n/g, `\n${indent}`)).join("\n");
    return `<${node.tag}${attrs}>\n${inner}\n</${node.tag}>`;
  }

  if (node.content === undefined || node.content === null) return `<${node.tag}${attrs}/>`;

  if (node.content instanceof Uint8Array) {
    const text = printable(node.content);
    if (text !== null && text.length) return `<${node.tag}${attrs}>${escapeXml(text)}</${node.tag}>`;
    return `<${node.tag}${attrs}>‹${node.content.length} bytes: ${bytesToHex(node.content, 24)}›</${node.tag}>`;
  }

  return `<${node.tag}${attrs}>${escapeXml(node.content)}</${node.tag}>`;
}

/** JSON-safe view of a node: binary content becomes base64 plus a hex preview. */
export function nodeToJson(node) {
  const out = { tag: node.tag, attrs: { ...(node.attrs || {}) } };
  if (Array.isArray(node.content)) out.content = node.content.map(nodeToJson);
  else if (node.content instanceof Uint8Array) {
    out.content = {
      bytes: node.content.length,
      base64: bytesToBase64(node.content),
      hex: bytesToHex(node.content, 96),
    };
  } else if (node.content !== undefined) out.content = node.content;
  return out;
}
