'use strict';

// .gx container writer.
//
// Unlike the framed network protocol in frames.js, this format IS documented —
// the layout below matches the published xgcode spec. It is included because you
// cannot usefully drive one of these printers without it, not because it was
// discovered here.
//
// 🔑 What is worth knowing, and is not in the spec: the printer only actually
// requires a well-formed BMP and a correct g-code offset. Every other header
// field is on-screen metadata. If the thumbnail is malformed or the offset is
// wrong, the file is rejected outright; if the filament estimate is nonsense,
// the printer prints it anyway and shows a wrong number.
//
//   offset  size  field
//   0x00    12    magic "xgcode 1.0\n\0"
//   0x0C    u32   0
//   0x10    u32   BMP offset (58)
//   0x14    u32   g-code offset
//   0x18    u32   g-code offset, repeated
//   0x1C    u32   print time, seconds
//   0x20    u32   filament 0 used, mm
//   0x24    u32   filament 1 used, mm
//   0x28    u16   extruder / material type
//   0x2A    u16   layer height, microns
//   0x2C    u16   reserved
//   0x2E    u16   perimeter shells
//   0x30    u16   print speed, mm/s
//   0x32    u16   bed temperature, C
//   0x34    u16   extruder 0 temperature, C
//   0x36    u16   extruder 1 temperature, C
//   0x38    u16   reserved
//   0x3A    14454 BMP, 80x60, 24bpp
//   14512         raw g-code

const HEADER_SIZE = 58;
const BMP_OFFSET = 58;
const BMP_W = 80, BMP_H = 60, BMP_BPP = 3;
const BMP_PIXELS = BMP_W * BMP_H * BMP_BPP;      // 14400
const BMP_SIZE = 54 + BMP_PIXELS;                // 14454
const GCODE_OFFSET = BMP_OFFSET + BMP_SIZE;      // 14512

/**
 * A minimal valid 80x60 24bpp BMP.
 * `rgb` is a [r,g,b] fill; pass pixel data yourself for a real thumbnail.
 * Rows are bottom-up and stored BGR. 80*3 = 240 is a multiple of 4, so there is
 * no row padding to worry about at this specific size.
 */
function thumbnail(rgb = [70, 70, 70], pixels = null) {
  const body = Buffer.alloc(BMP_PIXELS);
  if (pixels) {
    if (pixels.length !== BMP_PIXELS) {
      throw new Error(`thumbnail pixels must be ${BMP_PIXELS} bytes (80*60*3, BGR, bottom-up)`);
    }
    pixels.copy(body);
  } else {
    const [r, g, b] = rgb;
    for (let i = 0; i < BMP_PIXELS; i += 3) { body[i] = b; body[i + 1] = g; body[i + 2] = r; }
  }

  const bmp = Buffer.alloc(54);
  bmp.write('BM', 0, 'latin1');
  bmp.writeUInt32LE(BMP_SIZE, 2);
  bmp.writeUInt32LE(0, 6);
  bmp.writeUInt32LE(54, 10);        // pixel data offset
  bmp.writeUInt32LE(40, 14);        // DIB header size
  bmp.writeInt32LE(BMP_W, 18);
  bmp.writeInt32LE(BMP_H, 22);
  bmp.writeUInt16LE(1, 26);         // planes
  bmp.writeUInt16LE(24, 28);        // bpp
  bmp.writeUInt32LE(0, 30);         // BI_RGB, uncompressed
  bmp.writeUInt32LE(BMP_PIXELS, 34);
  bmp.writeInt32LE(2835, 38);       // ~72 dpi
  bmp.writeInt32LE(2835, 42);
  bmp.writeUInt32LE(0, 46);
  bmp.writeUInt32LE(0, 50);

  return Buffer.concat([bmp, body]);
}

/**
 * Wrap raw g-code in a .gx container.
 * `meta` is all optional and purely cosmetic on the printer's screen.
 */
function wrapGcode(gcode, meta = {}) {
  const {
    seconds = 0, filamentMM = 0, filamentMM1 = 0, extruderType = 1,
    layerHeightUM = 200, shells = 3, speedMMS = 60,
    bedTempC = 55, extruder0TempC = 210, extruder1TempC = 0,
    thumbnailRGB, thumbnailPixels,
  } = meta;

  const bmp = thumbnail(thumbnailRGB, thumbnailPixels);
  if (bmp.length !== BMP_SIZE) throw new Error(`bmp ${bmp.length} != ${BMP_SIZE}`);

  const h = Buffer.alloc(HEADER_SIZE);
  h.write('xgcode 1.0\n\0', 0, 'latin1');
  h.writeUInt32LE(0, 12);
  h.writeUInt32LE(BMP_OFFSET, 16);
  h.writeUInt32LE(GCODE_OFFSET, 20);
  h.writeUInt32LE(GCODE_OFFSET, 24);
  h.writeUInt32LE(Math.max(0, Math.round(seconds)), 28);
  h.writeUInt32LE(Math.max(0, Math.round(filamentMM)), 32);
  h.writeUInt32LE(Math.max(0, Math.round(filamentMM1)), 36);
  h.writeUInt16LE(extruderType, 40);
  h.writeUInt16LE(Math.max(0, Math.round(layerHeightUM)), 42);
  h.writeUInt16LE(0, 44);
  h.writeUInt16LE(shells, 46);
  h.writeUInt16LE(speedMMS, 48);
  h.writeUInt16LE(bedTempC, 50);
  h.writeUInt16LE(extruder0TempC, 52);
  h.writeUInt16LE(extruder1TempC, 54);
  h.writeUInt16LE(1, 56);

  return Buffer.concat([h, bmp, Buffer.isBuffer(gcode) ? gcode : Buffer.from(gcode, 'latin1')]);
}

/** Read the header of an existing .gx. Handy for checking a slicer's output. */
function readHeader(buf) {
  if (buf.length < HEADER_SIZE) throw new Error('too short to be a .gx');
  const magic = buf.subarray(0, 12).toString('latin1');
  if (!magic.startsWith('xgcode')) throw new Error(`not a .gx (magic ${JSON.stringify(magic)})`);
  return {
    magic,
    bmpOffset: buf.readUInt32LE(16),
    gcodeOffset: buf.readUInt32LE(20),
    gcodeOffsetRepeat: buf.readUInt32LE(24),
    seconds: buf.readUInt32LE(28),
    filamentMM: buf.readUInt32LE(32),
    layerHeightUM: buf.readUInt16LE(42),
    shells: buf.readUInt16LE(46),
    speedMMS: buf.readUInt16LE(48),
    bedTempC: buf.readUInt16LE(50),
    extruder0TempC: buf.readUInt16LE(52),
  };
}

module.exports = {
  wrapGcode, thumbnail, readHeader,
  HEADER_SIZE, BMP_OFFSET, BMP_SIZE, GCODE_OFFSET,
};
