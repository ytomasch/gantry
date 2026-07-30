'use strict';

// Run: node test/test.js
//
// Everything here runs against mock/printer.js — no hardware, nothing to brick.
//
// The suite deliberately includes negative controls. A test that can only pass
// proves nothing, so each of the three central claims is also asserted to FAIL
// when the rule behind it is broken on purpose.

const assert = require('assert');
const { MockPrinter } = require('../mock/printer');
const { Printer } = require('../src/client');
const { CHUNK, FRAME, buildFrame, frameCount, parseFrame } = require('../src/frames');
const { crc32 } = require('../src/crc32');
const gx = require('../src/gx');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); console.log(`  PASS  ${name}`); pass++; }
  catch (e) { console.log(`  FAIL  ${name}\n          ${e.message}`); fail++; }
};

const withMock = async (fn, opts) => {
  const mock = new MockPrinter(opts);
  const addr = await mock.listen(0);
  const printer = new Printer('127.0.0.1', { port: addr.port });
  try { return await fn(printer, mock); } finally { await mock.close(); }
};

const randomBytes = (n) => {
  const b = Buffer.alloc(n);
  // Deterministic filler; content only needs to be non-uniform.
  for (let i = 0; i < n; i++) b[i] = (i * 7 + (i >> 8) * 31) & 0xff;
  return b;
};

(async () => {
  console.log('gantry\n');

  console.log('frame format');

  await t('a frame is always 4112 bytes, even for a 1-byte file', () => {
    const f = buildFrame(Buffer.from([0x41]), 0);
    assert.strictEqual(f.length, FRAME);
    assert.strictEqual(f.length, 16 + 4096);
  });

  await t('magic is 5a 5a a5 a5', () => {
    const f = buildFrame(randomBytes(10), 0);
    assert.strictEqual(f.subarray(0, 4).toString('hex'), '5a5aa5a5');
  });

  await t('final short frame declares the REAL length, not 4096', () => {
    const size = CHUNK + 1679;                 // one full frame plus a remainder
    const data = randomBytes(size);
    const last = buildFrame(data, 1);
    assert.strictEqual(last.readUInt32BE(8), 1679, 'length field must be the real remainder');
    assert.strictEqual(last.length, FRAME, 'but the frame itself is still full size');
  });

  await t('final short frame is zero-padded after the real bytes', () => {
    const data = randomBytes(CHUNK + 10);
    const last = buildFrame(data, 1);
    const payload = last.subarray(16);
    assert.strictEqual(payload.length, CHUNK);
    assert.ok(payload.subarray(10).every((b) => b === 0), 'tail must be zeros');
    assert.deepStrictEqual(payload.subarray(0, 10), data.subarray(CHUNK));
  });

  await t('CRC covers the real bytes only, never the padding', () => {
    const data = randomBytes(CHUNK + 100);
    const last = buildFrame(data, 1);
    const real = data.subarray(CHUNK);
    assert.strictEqual(last.readUInt32BE(12), crc32(real));
    assert.notStrictEqual(last.readUInt32BE(12), crc32(last.subarray(16)),
      'if these matched, the CRC would be over the padded payload');
  });

  await t('an exact multiple of 4096 produces no extra frame', () => {
    assert.strictEqual(frameCount(CHUNK * 3), 3);
    assert.strictEqual(frameCount(CHUNK * 3 + 1), 4);
  });

  console.log('upload round trip');

  await t('a file that is NOT a multiple of 4096 arrives byte-identical', async () => {
    const data = randomBytes(CHUNK * 3 + 1679);
    await withMock(async (printer, mock) => {
      const res = await printer.upload('part.gx', data);
      assert.strictEqual(res.frames, 4);
      assert.ok(mock.lastFile, 'printer never assembled a file');
      assert.strictEqual(mock.lastFile.data.length, data.length,
        `assembled ${mock.lastFile.data.length}, sent ${data.length}`);
      assert.ok(mock.lastFile.data.equals(data), 'bytes differ after reassembly');
    });
  });

  await t('a file that IS an exact multiple arrives byte-identical', async () => {
    const data = randomBytes(CHUNK * 2);
    await withMock(async (printer, mock) => {
      await printer.upload('exact.gx', data);
      assert.ok(mock.lastFile.data.equals(data));
    });
  });

  await t('a file smaller than one frame arrives byte-identical', async () => {
    const data = randomBytes(37);
    await withMock(async (printer, mock) => {
      await printer.upload('tiny.gx', data);
      assert.strictEqual(mock.lastFile.data.length, 37);
      assert.ok(mock.lastFile.data.equals(data));
    });
  });

  await t('every frame passes CRC on arrival', async () => {
    const data = randomBytes(CHUNK * 5 + 3);
    await withMock(async (printer, mock) => {
      await printer.upload('crc.gx', data);
      assert.ok(!mock.log.some((l) => /BAD CRC/.test(l)), 'a frame failed CRC');
      assert.ok(!mock.log.some((l) => /out of order/.test(l)), 'frames arrived out of order');
    });
  });

  await t('a large file survives windowed flow control', async () => {
    const data = randomBytes(CHUNK * 120 + 11);     // well past the window of 8
    await withMock(async (printer, mock) => {
      const res = await printer.upload('big.gx', data, { window: 8 });
      assert.strictEqual(res.frames, 121);
      assert.ok(mock.lastFile.data.equals(data));
    });
  });

  console.log('negative controls — these must fail when the rule is broken');

  await t('a corrupted payload is caught by the CRC', async () => {
    const data = randomBytes(CHUNK * 2 + 40);
    const corrupt = (d, i) => {
      const f = buildFrame(d, i);
      if (i === 1) f[16 + 100] ^= 0xff;    // flip a byte AFTER the CRC was computed
      return f;
    };
    await withMock(async (printer, mock) => {
      await rawUpload(printer, mock, 'corrupt.gx', data, corrupt, { tolerateStall: true });
      assert.ok(mock.badCrc > 0, 'a corrupted frame should have failed its CRC');
    });
  });

  // NOT TESTED, deliberately: declaring 4096 on the final frame and CRCing the
  // padded payload. That frame is internally consistent — length and CRC agree
  // with each other — so nothing at the frame level can catch it, and under a
  // concatenate-then-trim model the extra zeros are cut back off and the file
  // still arrives correct. It may well be survivable. We match the vendor's real
  // remainder anyway, because that is what the capture shows and there is no
  // reason to deviate from the client the firmware was built against.

  await t('a short final frame is never assembled at all', async () => {
    // Truncating the frame to the real bytes is the other obvious guess.
    const data = randomBytes(CHUNK + 500);
    const short = (d, i) => buildFrame(d, i).subarray(0, 16 + Math.min(CHUNK, d.length - i * CHUNK));
    await withMock(async (printer, mock) => {
      await rawUpload(printer, mock, 'short.gx', data, short, { tolerateStall: true });
      const assembled = mock.lastFile ? mock.lastFile.data.length : 0;
      assert.notStrictEqual(assembled, data.length,
        'a truncated final frame should not reassemble correctly');
    });
  });

  await t('the mock wedges when commands are pipelined', async () => {
    await withMock(async (printer, mock) => {
      await new Promise((resolve) => {
        const net = require('net');
        const s = net.connect({ host: '127.0.0.1', port: mock.server.address().port }, () => {
          s.write('~M115\r\n~M105\r\n~M119\r\n');       // three at once, no waiting
          setTimeout(() => { s.destroy(); resolve(); }, 200);
        });
      });
      assert.ok(mock.wedged, 'pipelining should have wedged it');
      assert.ok(mock.log.some((l) => /WEDGED/.test(l)));
    });
  });

  await t('the mock wedges on a second overlapping connection', async () => {
    await withMock(async (printer, mock) => {
      const net = require('net');
      const port = mock.server.address().port;
      await new Promise((resolve) => {
        const a = net.connect({ host: '127.0.0.1', port }, () => {
          const b = net.connect({ host: '127.0.0.1', port }, () => {
            setTimeout(() => { a.destroy(); b.destroy(); resolve(); }, 200);
          });
        });
      });
      assert.ok(mock.wedged, 'two live connections should have wedged it');
    });
  });

  console.log('the client is safe by construction');

  await t('concurrent calls are serialized and never wedge the printer', async () => {
    await withMock(async (printer, mock) => {
      // Fire everything at once, the way a careless caller would.
      await Promise.all([
        printer.info(),
        printer.status(),
        printer.light(0, 0, 0),
        printer.status(),
        printer.upload('during.gx', randomBytes(CHUNK + 7)),
        printer.info(),
      ]);
      assert.ok(!mock.wedged, `client wedged the printer: ${mock.log.filter((l) => /WEDGED/.test(l)).join('; ')}`);
      assert.ok(mock.lastFile, 'the upload did not complete');
    });
  });

  await t('an upload never overlaps a status poll', async () => {
    await withMock(async (printer, mock) => {
      const poll = setInterval(() => { printer.status().catch(() => {}); }, 5);
      await printer.upload('poll.gx', randomBytes(CHUNK * 10 + 5));
      clearInterval(poll);
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(!mock.wedged, 'a poll overlapped the upload');
    });
  });

  await t('a read-only query does not take control', async () => {
    await withMock(async (printer, mock) => {
      await printer.status();
      assert.ok(!mock.log.some((l) => /^> M601/.test(l)), 'status should not send M601');
    });
  });

  console.log('.gx container');

  await t('header is 58 bytes and g-code lands at 14512', () => {
    const out = gx.wrapGcode('G28\nM104 S210\n');
    assert.strictEqual(gx.HEADER_SIZE, 58);
    assert.strictEqual(gx.GCODE_OFFSET, 14512);
    assert.strictEqual(out.subarray(14512).toString('latin1'), 'G28\nM104 S210\n');
  });

  await t('the embedded BMP is a valid 80x60 24bpp bitmap', () => {
    const out = gx.wrapGcode('G28\n');
    const bmp = out.subarray(58, 58 + 14454);
    assert.strictEqual(bmp.subarray(0, 2).toString('latin1'), 'BM');
    assert.strictEqual(bmp.readUInt32LE(2), 14454, 'BMP file size field');
    assert.strictEqual(bmp.readInt32LE(18), 80);
    assert.strictEqual(bmp.readInt32LE(22), 60);
    assert.strictEqual(bmp.readUInt16LE(28), 24);
  });

  await t('readHeader round-trips what wrapGcode wrote', () => {
    const out = gx.wrapGcode('G28\n', { seconds: 3661, filamentMM: 1234, layerHeightUM: 180, bedTempC: 60 });
    const h = gx.readHeader(out);
    assert.strictEqual(h.gcodeOffset, 14512);
    assert.strictEqual(h.seconds, 3661);
    assert.strictEqual(h.filamentMM, 1234);
    assert.strictEqual(h.layerHeightUM, 180);
    assert.strictEqual(h.bedTempC, 60);
  });

  await t('readHeader rejects something that is not a .gx', () => {
    assert.throws(() => gx.readHeader(Buffer.alloc(200)), /not a \.gx/);
  });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
})();

// Drive the mock with a deliberately wrong frame builder, bypassing the client.
async function rawUpload(printer, mock, name, data, frameFn, { tolerateStall = false } = {}) {
  const net = require('net');
  const port = mock.server.address().port;
  const path = `0:/user/${name}`;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  await new Promise((resolve, reject) => {
    const s = net.connect({ host: '127.0.0.1', port }, async () => {
      try {
        s.write('~M601 S1\r\n'); await wait(60);
        s.write(`~M28 ${data.length} ${path}\r\n`); await wait(60);
        const total = frameCount(data.length);
        for (let i = 0; i < total; i++) { s.write(frameFn(data, i)); await wait(20); }
        await wait(120);
        s.write('~M29\r\n'); await wait(120);
        s.destroy();
        resolve();
      } catch (e) { s.destroy(); tolerateStall ? resolve() : reject(e); }
    });
    s.on('error', (e) => (tolerateStall ? resolve() : reject(e)));
  });
}
