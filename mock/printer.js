'use strict';

const net = require('net');
const { CHUNK, HEADER, FRAME, MAGIC, parseFrame } = require('../src/frames');

// A fake FlashForge-style printer.
//
// It exists so you can develop against the protocol without a machine, and — more
// to the point — so you can prove your client does not do the things that WEDGE a
// real one. The two failure modes are simulated faithfully:
//
//   • Overlapping connections, or a second command written before the previous
//     `ok`, put this mock into the same permanent `Control failed.` state a real
//     printer enters. It stays wedged until you call `powerCycle()`, exactly as
//     the real firmware stays wedged until someone walks over and unplugs it.
//
//   • Sending raw bytes instead of frames after `M28` leaves it waiting, and it
//     recovers when the socket closes.
//
// On `M29` it reassembles what it received, trims to the size `M28` declared, and
// exposes it as `lastFile` so a test can assert the bytes survived the round trip.

class MockPrinter {
  constructor(opts = {}) {
    this.strict = opts.strict !== false;     // enforce the wedge rules
    this.machine = {
      name: opts.name || 'MockPrinter',
      type: opts.type || 'Mock',
      firmware: opts.firmware || '1.1.5',
      serial: opts.serial || 'SNMOCK00000000',
      build: opts.build || { x: 150, y: 150, z: 150 },
    };

    this.wedged = false;
    this.openConnections = 0;
    this.lastFile = null;        // { path, data }
    this.files = new Map();
    this.printing = null;
    this.log = [];

    this.server = net.createServer((sock) => this._onConnection(sock));
  }

  listen(port = 0, host = '127.0.0.1') {
    return new Promise((resolve) => {
      this.server.listen(port, host, () => resolve(this.server.address()));
    });
  }

  close() {
    return new Promise((resolve) => this.server.close(resolve));
  }

  /** What a person does when the firmware has wedged: walk over and unplug it. */
  powerCycle() {
    this.wedged = false;
    this.log.push('POWER CYCLE');
  }

  _wedge(why) {
    if (!this.wedged) {
      this.wedged = true;
      this.log.push(`WEDGED: ${why}`);
    }
  }

  _onConnection(sock) {
    this.openConnections++;

    // 🔴 A real one holds a single session. A second live connection is what
    // wedges it, and the wedge outlives both sockets.
    if (this.strict && this.openConnections > 1) {
      this._wedge('a second connection was opened while one was already live');
    }

    let mode = 'ascii';          // 'ascii' | 'frames'
    let text = '';               // pending ASCII
    let bin = Buffer.alloc(0);   // pending frame bytes
    let expecting = 0;           // bytes M28 said to expect
    let received = [];           // reassembled chunks
    let nextIndex = 0;
    let awaitingOk = false;      // a command is in flight
    let path = null;

    const say = (s) => sock.write(s, 'latin1');
    const ok = () => { awaitingOk = false; say('ok\r\n'); };
    const failWedged = () => say('CMD M601 Received.\r\nControl failed.\r\nok\r\n');

    let receivedBytes = 0;

    sock.on('data', (d) => {
      if (mode === 'frames') {
        bin = Buffer.concat([bin, d]);
        // Frames are fixed size, so this is unambiguous: 4112 bytes or wait.
        while (bin.length >= FRAME) {
          const frame = parseFrame(bin.subarray(0, FRAME));
          if (!frame) {
            // Not a frame — someone is streaming the file raw. A real printer
            // sits here waiting for a header forever.
            this.log.push('raw stream after M28 — waiting for a frame header that will never come');
            return;
          }
          bin = bin.subarray(FRAME);

          // ⚠️ ASSUMPTION, not an observation. The capture shows FlashPrint always
          // sends a CRC over the real bytes, so this mock refuses a frame whose
          // CRC does not match — which is what a checksum is for, and makes the
          // mock strict enough to catch a client that CRCs the zero padding by
          // mistake. What a real printer does with a bad CRC has NOT been tested
          // here; nobody sane sends one on purpose to a machine with a heater.
          if (!frame.crcValid) {
            this.log.push(`frame ${frame.index}: BAD CRC — rejected`);
            this.badCrc = (this.badCrc || 0) + 1;
            continue;
          }
          if (frame.index !== nextIndex) { this.log.push(`frame out of order: got ${frame.index}, wanted ${nextIndex}`); }
          nextIndex++;
          received.push(Buffer.from(frame.data));
          receivedBytes += frame.length;
          say('ok\r\n');

          // 🔑 Once the declared byte count has arrived, the printer goes back to
          // listening for ASCII commands — which is how `~M29` is heard at all.
          // Another reason the size in M28 has to be exact: understate it and the
          // remaining frames are parsed as commands; overstate it and the printer
          // waits for frames that never come.
          if (receivedBytes >= expecting) {
            mode = 'ascii';
            const tail = bin;
            bin = Buffer.alloc(0);
            if (tail.length) handleAscii(tail);
            return;
          }
        }
        return;
      }

      handleAscii(d);
    });

    const handleAscii = (d) => {
      text += d.toString('latin1');

      // 🔴 Pipelining check: more than one complete command arriving while an
      // earlier one is unanswered is exactly what the real firmware cannot take.
      const lines = text.split(/\r?\n/);
      text = lines.pop();
      const commands = lines.filter((l) => l.trim().length);
      if (this.strict && commands.length > 1) {
        this._wedge(`${commands.length} commands arrived together (pipelined)`);
      }

      for (const line of commands) {
        if (this.strict && awaitingOk) {
          this._wedge('a command was sent before the previous one was acknowledged');
        }
        awaitingOk = true;
        const cmd = line.trim().replace(/^~/, '');
        this.log.push(`> ${cmd}`);

        if (this.wedged) { failWedged(); awaitingOk = false; continue; }

        if (/^M601/.test(cmd)) { say('CMD M601 Received.\r\nControl Success.\r\n'); ok(); }
        else if (/^M602/.test(cmd)) { say('CMD M602 Received.\r\nControl Release.\r\n'); ok(); }
        else if (/^M115/.test(cmd)) {
          const m = this.machine;
          say(`CMD M115 Received.\r\nMachine Type: ${m.type}\r\nMachine Name: ${m.name}\r\n`
            + `Firmware: ${m.firmware}\r\nSN: ${m.serial}\r\n`
            + `X: ${m.build.x} Y: ${m.build.y} Z: ${m.build.z}\r\nTool Count: 1\r\n`);
          ok();
        }
        else if (/^M105/.test(cmd)) { say('CMD M105 Received.\r\nT0:24 /0 B:22 /0\r\n'); ok(); }
        else if (/^M119/.test(cmd)) {
          say(`CMD M119 Received.\r\nEndstop: X-max:0 Y-max:0 Z-min:0\r\n`
            + `MachineStatus: ${this.printing ? 'BUILDING_FROM_SD' : 'READY'}\r\nMoveMode: READY\r\nStatus: S:1 L:0 J:0 F:0\r\n`);
          ok();
        }
        else if (/^M27/.test(cmd)) {
          const total = this.printing ? this.printing.total : 0;
          say(`CMD M27 Received.\r\nSD printing byte ${this.printing ? this.printing.at : 0}/${total}\r\n`);
          ok();
        }
        else if (/^M114/.test(cmd)) { say('CMD M114 Received.\r\nX:0.00 Y:0.00 Z:0.00 A:0 B:0\r\n'); ok(); }
        else if (/^M28\s+(\d+)\s+(\S+)/.test(cmd)) {
          const m = cmd.match(/^M28\s+(\d+)\s+(\S+)/);
          expecting = parseInt(m[1], 10);
          path = m[2];
          received = []; nextIndex = 0; bin = Buffer.alloc(0);
          mode = 'frames';
          this.log.push(`M28: expecting ${expecting} bytes at ${path}`);
          say(`CMD M28 Received.\r\nWriting to file: ${path}\r\n`);
          ok();
        }
        else if (/^M29/.test(cmd)) {
          // 🔴 The whole point. Concatenate the frame payloads and trim to the
          // size M28 declared — that is how the final frame's zero padding is
          // discarded. If a client padded the length field instead of the
          // payload, this comes out the wrong size or with trailing zeros.
          const joined = Buffer.concat(received);
          const data = joined.subarray(0, expecting);
          this.lastFile = { path, data };
          this.files.set(path, data);
          this.log.push(`M29: assembled ${data.length} bytes from ${received.length} frames (declared ${expecting})`);
          mode = 'ascii';
          say('CMD M29 Received.\r\nDone saving file.\r\n');
          ok();
        }
        else if (/^M23\s+(\S+)/.test(cmd)) {
          const p = cmd.match(/^M23\s+(\S+)/)[1];
          const f = this.files.get(p);
          this.printing = { path: p, at: 0, total: f ? f.length : 0 };
          say(`CMD M23 Received.\r\nFile opened: ${p}\r\nFile selected\r\n`);
          ok();
        }
        else if (/^(M25|M24|M26|G28|M146|M104|M140|M107|M18)/.test(cmd)) {
          if (/^M26/.test(cmd)) this.printing = null;
          say(`CMD ${cmd.split(/\s/)[0]} Received.\r\n`);
          ok();
        }
        else { say(`CMD ${cmd.split(/\s/)[0]} Received.\r\n`); ok(); }
      }
    };

    const done = () => {
      this.openConnections = Math.max(0, this.openConnections - 1);
      if (mode === 'frames') {
        // The recoverable hang: closing the socket clears it.
        this.log.push('socket closed while awaiting frames — recovered');
        mode = 'ascii';
      }
    };
    sock.on('close', done);
    sock.on('error', done);
  }
}

module.exports = { MockPrinter };

// Run directly to get a listening mock:  node mock/printer.js [port]
if (require.main === module) {
  const port = parseInt(process.argv[2] || '8899', 10);
  const p = new MockPrinter();
  p.listen(port).then((addr) => {
    console.log(`mock printer on ${addr.address}:${addr.port} (strict wedge rules ON)`);
    setInterval(() => {
      if (p.wedged) console.log('  !! wedged — a real printer would need a power cycle');
    }, 5000);
  });
}
