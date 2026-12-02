// Draws the field app's home-screen icons (a sun rising over the sea, in the brand colours) as PNG
// files, with no image library: shapes are sampled 4x4 per pixel for smooth edges and written with
// Node's built-in zlib. Run: node scripts/make-field-icons.js   (output is committed, so you rarely need to.)
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const NAVY = [0x08, 0x2e, 0x47], SKY = [0xa8, 0xeb, 0xf6], LAGOON = [0x04, 0xbd, 0xb4];

// Colour at a point (x, y in 0..1). Everything important stays inside the centre 60% so the same
// artwork also works as a "maskable" icon (phones may crop the corners into a circle).
function colourAt(x, y) {
  if (Math.hypot(x - 0.5, y - 0.46) < 0.17 && y < 0.57) return SKY; // the sun, cut off by the sea
  if (y >= 0.6 && y < 0.7 && Math.abs(x - 0.5) < 0.24) return LAGOON; // the sea
  if (y >= 0.75 && y < 0.8 && Math.abs(x - 0.5) < 0.24) return SKY; // a wave line
  return NAVY;
}

function png(size) {
  const raw = Buffer.alloc(size * (size * 3 + 1));
  const S = 4;
  for (let py = 0; py < size; py++) {
    raw[py * (size * 3 + 1)] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        const c = colourAt((px + (sx + 0.5) / S) / size, (py + (sy + 0.5) / S) / size);
        r += c[0]; g += c[1]; b += c[2];
      }
      const o = py * (size * 3 + 1) + 1 + px * 3;
      raw[o] = Math.round(r / (S * S)); raw[o + 1] = Math.round(g / (S * S)); raw[o + 2] = Math.round(b / (S * S));
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const out = path.join(__dirname, "..", "src", "field", "static");
fs.mkdirSync(out, { recursive: true });
for (const [name, size] of [["icon-192.png", 192], ["icon-512.png", 512], ["icon-maskable-512.png", 512]]) {
  fs.writeFileSync(path.join(out, name), png(size));
}
console.log("icons written to", out);
