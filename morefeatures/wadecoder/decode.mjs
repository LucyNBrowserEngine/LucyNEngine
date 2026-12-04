#!/usr/bin/env bun
// Decode WhatsApp binary frames from the command line.
//
//   bun morefeatures/wadecoder/decode.mjs "f8 01 18"
//   bun morefeatures/wadecoder/decode.mjs "AAEC..." --hex --json
//   bun morefeatures/wadecoder/decode.mjs --frames nothing-data/ws-frames.jsonl
//
// The frames file is the one `lucyn --ws-dir` writes (or every line of the raw
// Moonbug stream that has {"event":"wsFrame"}). Binary frames only keep the
// first 64 bytes in a capture; decode those partially, or paste a full frame.

import { readFileSync } from "node:fs";
import { countNodes, decodeFrame, formatNode, nodeToJson } from "./wabinary.js";

const argv = process.argv.slice(2);

function usage(code = 0) {
  console.log(`wadecoder — decode WhatsApp binary XML

  bun morefeatures/wadecoder/decode.mjs <frame> [options]

  frame                 hex ("00 f8 01 18"), base64, text, @file, or a captured
                        "[binary 42 bytes] 00 f8 …" preview
  --hex                 force hex input
  --base64              force base64 input
  --text                force text input (auto is the default)
  --json                print the JSON node instead of the XML tree
  --frames <file>       decode every binary frame in a Moonbug JSONL/NDJSON file
  --limit <n>           with --frames, stop after n frames (default 50)
  -h, --help            this text

  Exit status is 1 when the frame could not be decoded.`);
  process.exit(code);
}

let json = false;
let encoding = "auto";
let framesFile = "";
let limit = 50;
let input = "";

for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === "--json") json = true;
  else if (arg === "--hex") encoding = "hex";
  else if (arg === "--base64") encoding = "base64";
  else if (arg === "--text") encoding = "text";
  else if (arg === "--frames") framesFile = argv[++i] || "";
  else if (arg === "--limit") limit = Number(argv[++i]) || 50;
  else if (arg === "-h" || arg === "--help") usage(0);
  else if (!input) input = arg;
  else usage(2);
}

function printFrame(frame) {
  const { node, compressed, bytes, frameBytes } = frame;
  const nodes = countNodes(node);
  console.log(
    `— ${compressed ? "zlib-deflated" : "plain"} · ${bytes} B decoded from ${frameBytes} B · ${nodes} node(s)`,
  );
  console.log(json ? JSON.stringify(nodeToJson(node), null, 2) : formatNode(node));
}

if (framesFile) {
  let text;
  try {
    text = readFileSync(framesFile, "utf8");
  } catch (error) {
    console.error(`cannot read ${framesFile}: ${error.message}`);
    process.exit(1);
  }
  let seen = 0;
  let ok = 0;
  let failed = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const frame = entry.event === "wsFrame" ? entry : entry.event ? null : entry;
    if (!frame || String(frame.type) !== "binary" || !frame.data) continue;
    seen++;
    console.log(`\n# ${frame.direction || "?"} ${frame.url || "?"} (${frame.bytes || 0} B)`);
    try {
      printFrame(await decodeFrame(frame.data, { encoding: "auto" }));
      ok++;
    } catch (error) {
      console.log(`✗ ${error.message}`);
      failed++;
    }
    if (seen >= limit) break;
  }
  console.log(`\n${seen} binary frame(s): ${ok} decoded, ${failed} failed`);
  process.exit(failed && !ok ? 1 : 0);
}

if (!input) usage(2);

let source = input;
if (source.startsWith("@")) {
  try {
    source = readFileSync(source.slice(1), "utf8");
  } catch (error) {
    console.error(`cannot read ${source.slice(1)}: ${error.message}`);
    process.exit(1);
  }
}

try {
  printFrame(await decodeFrame(source, { encoding }));
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exit(1);
}
