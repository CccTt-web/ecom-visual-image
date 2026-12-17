import { inflateSync } from 'node:zlib';

function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let i = 0; i < 8; i++) {
      value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
    }
  }
  return (value ^ 0xffffffff) >>> 0;
}

/**
 * Strict, zero-dependency container validation for PNG, JPEG, and WebP images.
 * Verifies headers, checksums/markers, and complete pixel payloads without spawning shells.
 */
export function imageInfo(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 32 * 1024 * 1024) {
    throw new Error('Invalid image length');
  }

  // PNG
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    let offset = 8;
    let width = 0;
    let height = 0;
    let ended = false;
    let depth = 0;
    let color = 0;
    let interlace = 0;
    let header = false;
    let palette = false;
    const chunks = [];

    while (offset + 12 <= bytes.length) {
      const n = bytes.readUInt32BE(offset);
      if (n > bytes.length - offset - 12) throw new Error('Truncated PNG');
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (crc32(bytes.subarray(offset + 4, offset + 8 + n)) !== bytes.readUInt32BE(offset + 8 + n)) {
        throw new Error('Invalid PNG checksum');
      }
      if (offset === 8 && (type !== 'IHDR' || n !== 13)) {
        throw new Error('Invalid PNG header');
      }
      if (type === 'IHDR') {
        if (header) throw new Error('Duplicate PNG header');
        header = true;
        width = bytes.readUInt32BE(offset + 8);
        height = bytes.readUInt32BE(offset + 12);
        depth = bytes[offset + 16];
        color = bytes[offset + 17];
        interlace = bytes[offset + 20];
        const validDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
        if (
          !validDepths[color]?.includes(depth) ||
          bytes[offset + 18] !== 0 ||
          bytes[offset + 19] !== 0 ||
          interlace > 1
        ) {
          throw new Error('Unsupported PNG header');
        }
      }
      if (type === 'PLTE') {
        if (n === 0 || n % 3 || n > 768) throw new Error('Invalid PNG palette');
        palette = true;
      }
      if (type === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + n));
      offset += n + 12;
      if (type === 'IEND') {
        if (n !== 0) throw new Error('Invalid PNG end');
        ended = true;
        break;
      }
    }

    if (!ended || !chunks.length || !width || !height || width * height > 100_000_000 || (color === 3 && !palette)) {
      throw new Error('Incomplete PNG');
    }

    const raw = inflateSync(Buffer.concat(chunks), {
      maxOutputLength: Math.min(512 * 1024 * 1024, (width * 8 + 1) * height * 2 + 1024),
    });
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color];
    let cursor = 0;
    const passes = interlace
      ? [
          [0, 0, 8, 8],
          [4, 0, 8, 8],
          [0, 4, 4, 8],
          [2, 0, 4, 4],
          [0, 2, 2, 4],
          [1, 0, 2, 2],
          [0, 1, 1, 2],
        ]
      : [[0, 0, 1, 1]];

    for (const [x, y, dx, dy] of passes) {
      const w = Math.max(0, Math.ceil((width - x) / dx));
      const h = Math.max(0, Math.ceil((height - y) / dy));
      if (!w || !h) continue;
      const row = Math.ceil((w * channels * depth) / 8);
      for (let j = 0; j < h; j++) {
        if (cursor >= raw.length || raw[cursor] > 4) throw new Error('Invalid PNG scanline');
        cursor += row + 1;
      }
    }
    if (cursor !== raw.length) throw new Error('Incomplete PNG pixel rows');
    return { mimeType: 'image/png', extension: 'png', width, height };
  }

  // JPEG
  if (bytes[0] === 255 && bytes[1] === 216) {
    let p = 2;
    let width = 0;
    let height = 0;
    let scan = false;
    let scanData = 0;
    let components = 0;
    let quantization = false;
    let huffman = false;

    while (p < bytes.length - 1) {
      if (bytes[p++] !== 255) {
        if (scan) {
          scanData++;
          continue;
        }
        throw new Error('Invalid JPEG');
      }
      while (bytes[p] === 255) p++;
      const marker = bytes[p++];
      if (marker === 217) {
        if (!width || !height || !scan || !scanData || !quantization || !huffman) {
          throw new Error('Incomplete JPEG');
        }
        return { mimeType: 'image/jpeg', extension: 'jpg', width, height };
      }
      if (marker === 0) {
        if (!scan) throw new Error('Invalid JPEG stuffing');
        scanData++;
        continue;
      }
      if (marker === 216 || marker === 1 || (marker >= 208 && marker <= 215)) continue;
      if (p + 2 > bytes.length) break;
      const n = bytes.readUInt16BE(p);
      if (n < 2 || p + n > bytes.length) throw new Error('Truncated JPEG');
      if ([192, 193, 194].includes(marker)) {
        if (n < 8) throw new Error('Invalid JPEG frame');
        components = bytes[p + 7];
        if (!components || components > 4 || n !== 8 + 3 * components) {
          throw new Error('Invalid JPEG components');
        }
        height = bytes.readUInt16BE(p + 3);
        width = bytes.readUInt16BE(p + 5);
        if (!width || !height || width * height > 100_000_000) {
          throw new Error('Invalid JPEG dimensions');
        }
      }
      if (marker === 219) {
        if (n < 67) throw new Error('Empty JPEG quantization table');
        quantization = true;
      }
      if (marker === 196) {
        if (n < 19) throw new Error('Empty JPEG Huffman table');
        huffman = true;
      }
      if (marker === 218) {
        const c = bytes[p + 2];
        if (!components || !c || c > components || n !== 6 + 2 * c) {
          throw new Error('Invalid JPEG scan');
        }
        scan = true;
      }
      p += n;
    }
    throw new Error('Missing JPEG end');
  }

  // WebP
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    if (bytes.length < 30 || bytes.readUInt32LE(4) + 8 !== bytes.length) {
      throw new Error('Truncated WebP');
    }
    let p = 12;
    let width = 0;
    let height = 0;
    let body = false;

    while (p + 8 <= bytes.length) {
      const type = bytes.toString('ascii', p, p + 4);
      const n = bytes.readUInt32LE(p + 4);
      const s = p + 8;
      if (n > bytes.length - s) throw new Error('Truncated WebP chunk');
      if (type === 'VP8X' && n >= 10) {
        width = bytes.readUIntLE(s + 4, 3) + 1;
        height = bytes.readUIntLE(s + 7, 3) + 1;
      }
      if (type === 'VP8L' && n > 5 && bytes[s] === 47) {
        const v = bytes.readUInt32LE(s + 1);
        if (v >>> 29) throw new Error('Invalid WebP version');
        width = (v & 16383) + 1;
        height = ((v >>> 14) & 16383) + 1;
        body = true;
      }
      if (type === 'VP8 ' && n > 10 && bytes.subarray(s + 3, s + 6).equals(Buffer.from([157, 1, 42]))) {
        const tag = bytes.readUIntLE(s, 3);
        const partition = tag >>> 5;
        if ((tag & 1) || !(tag & 16) || ((tag >>> 1) & 7) > 3 || !partition || 10 + partition >= n) {
          throw new Error('Incomplete WebP frame');
        }
        width = bytes.readUInt16LE(s + 6) & 16383;
        height = bytes.readUInt16LE(s + 8) & 16383;
        body = true;
      }
      p = s + n + (n % 2);
    }

    if (!body || !width || !height || width * height > 100_000_000 || p !== bytes.length) {
      throw new Error('Incomplete WebP');
    }
    return { mimeType: 'image/webp', extension: 'webp', width, height };
  }

  throw new Error('Only complete PNG/JPEG/WebP containers are accepted');
}
