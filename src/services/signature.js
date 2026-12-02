"use strict";
const { deflateSync, crc32 } = require("node:zlib");

// Keep previously issued wording available for phones syncing after a release.
const currentVersion = "photo-v1";
const terms = Object.freeze({
  "photo-v1": "I give Solomon Rise & Care Association permission to use the photo shown here on its website and in reports about its programs. I am the person pictured or their parent or guardian. I can ask the association to withdraw this permission.",
});

// Accept only a fixed monochrome bitmap. Encode the PNG here so uploaded image
// files, metadata, and executable content never enter the signed record.
function signaturePng(bits) {
  if (typeof bits !== "string" || bits.length !== 5120 || !/^[A-Za-z0-9+/]+$/.test(bits)) return null;
  const ink = Buffer.from(bits, "base64");
  if (!ink.some(b => b !== 0)) return null;
  const raw = Buffer.alloc(41 * 96);
  for (let y = 0; y < 96; y++) {
    for (let i = 0; i < 40; i++) raw[y * 41 + 1 + i] = 255 ^ ink[y * 40 + i];
  }
  function chunk(name, data) {
    const body = Buffer.concat([Buffer.from(name), data]);
    const size = Buffer.alloc(4), checksum = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    checksum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, checksum]);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(320); header.writeUInt32BE(96, 4); header[8] = 1;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
module.exports = { terms, currentVersion, signaturePng };
