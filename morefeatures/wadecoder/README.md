# wadecoder — WhatsApp binary XML, decoded

WhatsApp Web does not speak XML on the wire. Chat, status, receipt and IQ
traffic is a tokenised binary stream: single/double-byte dictionary tokens for
common tag and attribute names, length-prefixed strings, packed nibble/hex
strings, JID pairs and nested lists. A frame may also be deflated behind a flag
byte.

This folder is the decoder for that format, kept **outside the engine's C++
modules** on purpose: the engine only knows how to capture bytes; one protocol's
tables live here, where they can change without touching the code that supports
every website. It is part of LucyN and ships in the same repo and release.

> This is not a WhatsApp client. It decodes bytes you already captured in your
> own browser session. Nothing here authenticates, sends, or bypasses anything.

## Decode a captured frame

Moonbug already records every WebSocket frame. Its binary entries keep the first
64 bytes as hex plus the real byte count; short frames decode directly, and a
full frame can be pasted when you have one.

```bash
# one frame: hex, base64, text, @file, or a captured "[binary N bytes] …" preview
bun morefeatures/wadecoder/decode.mjs "00 f8 01 19"
bun morefeatures/wadecoder/decode.mjs "AAH4ARk=" --base64 --json
bun morefeatures/wadecoder/decode.mjs @frame.hex

# every binary frame in a Moonbug JSONL capture (--ws-dir writes this file)
bun morefeatures/wadecoder/decode.mjs --frames nothing-data/ws-frames.jsonl --limit 20
```

You get the XML-ish tree (`<iq type="set" to="status@broadcast">…`) or, with
`--json`, the node object.

## Use it from code

```js
import { decodeFrame, formatNode, nodeToJson, countNodes } from "./wabinary.js";

const { node, compressed, bytes } = await decodeFrame(frame, { encoding: "auto" });
console.log(compressed, bytes, countNodes(node));
console.log(formatNode(node));       // <iq type="get" id="1" to="s.whatsapp.net"/>
console.log(nodeToJson(node));       // plain JSON, binary content as base64
```

`decodeFrame(input, { encoding })` accepts a `Uint8Array`, `ArrayBuffer`, hex
(with or without spaces/`0x`), base64, or raw text. It understands:

* the `0x00` plain-frame prefix and the `0x02` deflate flag (raw deflate, which
  is what WhatsApp sends; a zlib-wrapped body still decodes too),
* LucyN's captured preview form `[binary 812 bytes] 00 01 …`,
* raw nodes with no flag byte at all.

Lower-level pieces are exported too: `decodeNode(bytes, { index })` for one
node from already-decompressed bytes, `toBytes()` for input normalisation,
`formatNode()`, `nodeToJson()`, `bytesToHex()`, `bytesToBase64()`.

## Run the tests

```bash
bun test morefeatures/wadecoder
```

The tests build their fixtures with a small encoder over the same token tables,
so they check the decoder against the real format rather than a hard-coded hex
blob. They cover token-only nodes, nested content, JID pairs, nibble/hex packed
strings, binary payloads, zlib frames, input encodings, captured previews and
truncated frames.

## Credit

The wire format and the token tables are from
[Baileys](https://github.com/WhiskeySockets/Baileys) (`src/WABinary`), MIT
licensed. `tokens.js` is that project's `constants.ts` with the TypeScript
annotations stripped; `wabinary.js` is an independent, dependency-free decoder
for the same format.
