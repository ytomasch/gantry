'use strict';

// The framed data protocol used between `~M28` (open file for write) and `~M29`
// (close it).
//
// 🔴 THIS IS THE PART THAT IS NOT WRITTEN DOWN ANYWHERE. It was recovered by
// putting a transparent TCP proxy between FlashPrint and a printer and reading
// the bytes (see tools/ff-proxy.py). Everything here is byte-for-byte what the
// vendor's own client sends.
//
// Frame layout, 4112 bytes, every time:
//
//   offset  size  field
//   0       4     magic 5a 5a a5 a5
//   4       4     frame counter, big-endian, starting at 0
//   8       4     length, big-endian
//   12      4     crc32, big-endian
//   16      4096  payload
//
// 🔴 THE TRAP, and it is the whole reason a naive implementation fails:
//
//   The PAYLOAD is always exactly 4096 bytes. The final chunk of a file is
//   almost never 4096 bytes, so it is ZERO-PADDED up to 4096.
//
//   The LENGTH and CRC fields are NOT padded. They describe the real bytes —
//   length is the true remainder (1679, say) and the crc is computed over those
//   1679 bytes only, not over the padded 4096.
//
// So the frame is a fixed-size envelope carrying a variable-size payload, and
// the two halves of the header disagree with the payload size on purpose. Send a
// short final frame and the printer waits forever for the missing bytes. Pad the
// length field to 4096 to "match" the payload and the CRC check fails, or worse,
// 2417 zero bytes get appended to the file.
//
// The printer knows the real file size because `~M28 <size> <path>` told it, and
// it trims accordingly.

const { crc32 } = require('./crc32');

const CHUNK = 4096;
const HEADER = 16;
const FRAME = HEADER + CHUNK;      // 4112
const MAGIC = Buffer.from([0x5a, 0x5a, 0xa5, 0xa5]);

/** Number of frames a payload of `size` bytes will produce. */
function frameCount(size) {
  return Math.ceil(size / CHUNK);
}

/**
 * Build frame `i` of `data`.
 * Always returns exactly 4112 bytes, including for the final short chunk.
 */
function buildFrame(data, i) {
  const start = i * CHUNK;
  const real = data.subarray(start, Math.min(start + CHUNK, data.length));

  const payload = Buffer.alloc(CHUNK);   // zero-filled …
  real.copy(payload);                    // … then the real bytes on top

  const header = Buffer.alloc(HEADER);
  MAGIC.copy(header, 0);
  header.writeUInt32BE(i >>> 0, 4);
  header.writeUInt32BE(real.length >>> 0, 8);   // REAL length, not 4096
  header.writeUInt32BE(crc32(real), 12);        // CRC over REAL bytes only

  return Buffer.concat([header, payload]);
}

/**
 * Parse one frame. Used by the mock printer, and by anyone verifying a capture.
 * Returns null if the buffer is not a complete, well-formed frame.
 */
function parseFrame(buf) {
  if (buf.length < FRAME) return null;
  if (!buf.subarray(0, 4).equals(MAGIC)) return null;
  const index = buf.readUInt32BE(4);
  const length = buf.readUInt32BE(8);
  const crc = buf.readUInt32BE(12);
  if (length > CHUNK) return null;
  const real = buf.subarray(HEADER, HEADER + length);
  return { index, length, crc, data: real, crcValid: crc32(real) === crc };
}

module.exports = { CHUNK, HEADER, FRAME, MAGIC, frameCount, buildFrame, parseFrame };
