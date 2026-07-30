'use strict';

const net = require('net');
const { CHUNK, frameCount, buildFrame } = require('./frames');

// A client for the FlashForge-style TCP control protocol on port 8899.
//
// The command layer is ASCII and simple: send `~M115\r\n`, read until a line
// that is `ok`. What is not simple, and what this class exists to enforce, is
// how few of those conversations the firmware will tolerate at once.
//
// 🔴🔴 ONE CONNECTION. ONE COMMAND IN FLIGHT. ALWAYS.
//
// This firmware holds a single session. Open a second connection while one is
// live, or write several commands without waiting for each `ok`, and it wedges:
// from then on it answers EVERY request, on every new connection, with
//
//     CMD M601 Received.
//     Control failed.
//     ok
//
// and it stays that way. `~M602` does not clear it. `~M601` does not clear it.
// It is a firmware hang, not a control lock, and the only recovery is physically
// power-cycling the printer. There is no remote way out.
//
// That is why serialization is built into this class rather than documented as
// advice. Every operation — status polls, control commands, uploads — queues on
// one promise chain with a cooldown between connections. You cannot accidentally
// overlap two operations through this API, and you should not build a second
// client against the same printer.

const DEFAULT_PORT = 8899;
const COOLDOWN_MS = 300;      // gap after closing, so the printer frees its session
const UPLOAD_COOLDOWN_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Printer {
  /**
   * @param {string} host
   * @param {object} [opts]
   * @param {number} [opts.port=8899]
   * @param {number} [opts.timeout=6000]   per-conversation timeout, ms
   */
  constructor(host, opts = {}) {
    if (!host) throw new Error('gantry: a printer host is required');
    this.host = host;
    this.port = opts.port || DEFAULT_PORT;
    this.timeout = opts.timeout || 6000;
    this._chain = Promise.resolve();
  }

  /** Queue `fn` behind everything already pending, then hold the line quiet. */
  _serialize(fn, cooldown = COOLDOWN_MS) {
    const result = this._chain.then(fn, fn);
    this._chain = result.then(() => sleep(cooldown), () => sleep(cooldown));
    return result;
  }

  /**
   * Run one or more commands on a single connection, strictly one at a time:
   * send, wait for `ok`, send the next. Returns the concatenated raw reply.
   *
   * Commands are written WITHOUT the leading `~`; it is added here.
   */
  command(commands, timeout = this.timeout) {
    const list = Array.isArray(commands) ? commands : [commands];
    return this._serialize(() => new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      let buf = '', acc = '', i = 0, settled = false;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.end(); sock.destroy(); } catch { /* already gone */ }
        if (err && !acc) reject(err); else resolve(acc);
      };
      const timer = setTimeout(() => finish(new Error('gantry: printer timeout')), timeout);
      const send = () => sock.write(`~${list[i]}\r\n`, 'latin1');

      sock.on('connect', send);
      sock.on('data', (d) => {
        buf += d.toString('latin1');
        // Every reply terminates with a line that is just `ok`. Waiting for it,
        // rather than for a byte count or a delay, is what keeps this in step.
        if (/ok\r?\n/.test(buf)) {
          acc += buf;
          buf = '';
          if (++i < list.length) send(); else finish();
        }
      });
      sock.on('error', finish);
    }));
  }

  /**
   * Run commands that change machine state, wrapped in the control handshake.
   *
   * 🔑 Read-only queries do NOT need this and should not use it — taking control
   * for a temperature reading is how you end up holding a session you did not
   * need. Control is for motion, heaters, lights, and job management.
   */
  control(commands) {
    const list = Array.isArray(commands) ? commands : [commands];
    return this.command(['M601 S1', ...list, 'M602']);
  }

  // --- reads ---------------------------------------------------------------

  async info() { return parseInfo(await this.command('M115')); }

  /** Temperatures, machine state, job progress and head position in one pass. */
  async status() {
    const raw = await this.command(['M105', 'M119', 'M27', 'M114']);
    return parseStatus(raw);
  }

  // --- control -------------------------------------------------------------

  pause()    { return this.control('M25'); }
  resume()   { return this.control('M24'); }
  cancel()   { return this.control('M26'); }
  home()     { return this.control('G28'); }
  cooldown() { return this.control(['M104 S0 T0', 'M140 S0']); }

  /** LED colour, 0-255 each. `light(0,0,0)` turns it off. */
  light(r = 255, g = 255, b = 255) {
    return this.control(`M146 r${r|0} g${g|0} b${b|0} F0`);
  }

  /** Start a file already on the printer. Path is as reported by the printer. */
  start(remotePath) { return this.command(`M23 ${remotePath}`); }

  // --- upload --------------------------------------------------------------

  /**
   * Upload a file and optionally start printing it.
   *
   * Sequence: M601 S1 → M28 <rawSize> <path> → framed data → M29 → [M23] → M602
   *
   * 🔴 After `M28` the connection switches to the BINARY framed protocol. Writing
   * the file as a raw stream here — the obvious thing to try — leaves the
   * firmware waiting for a frame header that never arrives, and it hangs. That
   * hang is the recoverable one: closing the socket clears it, no power cycle.
   * It is a different failure from the session wedge described above.
   *
   * @param {string} name      filename on the printer, extension included
   * @param {Buffer} data      file contents
   * @param {object} [opts]
   * @param {boolean} [opts.start=false]   begin printing once uploaded
   * @param {number} [opts.window=8]       unacknowledged frames allowed in flight
   * @param {function} [opts.onProgress]   ({sent, total, acked}) => void
   */
  upload(name, data, opts = {}) {
    const { start = false, window = 8, timeout = 300000, dir = '0:/user', onProgress } = opts;
    if (!Buffer.isBuffer(data)) throw new Error('gantry: upload data must be a Buffer');
    const remotePath = `${dir}/${name}`;

    return this._serialize(() => new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      let settled = false, acks = 0, base = 0, rx = '';

      const end = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.end(); sock.destroy(); } catch { /* already gone */ }
        err ? reject(err) : resolve(val);
      };
      const timer = setTimeout(() => end(new Error('gantry: upload timeout')), timeout);
      sock.on('error', (e) => end(e));

      // The printer acks each frame with `ok`. Counting them is the only
      // backpressure signal available — there is no per-frame reply to match up.
      sock.on('data', (d) => {
        rx += d.toString('latin1');
        acks = (rx.match(/ok\.?\r?\n/gi) || []).length;
        if (rx.length > 1e5) rx = rx.slice(-2000);
      });

      const wait = sleep;
      const writeBuf = (b) => new Promise((res) => {
        let off = 0;
        const pump = () => {
          while (off < b.length) {
            const e = Math.min(off + 65536, b.length);
            const ok = sock.write(b.subarray(off, e));
            off = e;
            if (!ok) { sock.once('drain', pump); return; }
          }
          res();
        };
        pump();
      });

      // Let the ack count settle before M29, or the close races the last frames.
      const waitQuiet = async (idle = 3000, max = 60000) => {
        let last = -1, since = Date.now();
        while (Date.now() - since < max) {
          await wait(300);
          if (acks !== last) { last = acks; since = Date.now(); }
          else if (Date.now() - since >= idle) return;
        }
      };

      sock.on('connect', async () => {
        try {
          const total = frameCount(data.length);

          sock.write('~M601 S1\r\n', 'latin1');
          await wait(1200);

          // 🔴 M28 carries the RAW size, not the padded-frames size. This is what
          // lets the printer trim the final frame's zero padding back off.
          sock.write(Buffer.from(`~M28 ${data.length} ${remotePath}\r\n`, 'latin1'));
          await wait(1500);
          base = acks;

          for (let i = 0; i < total; i++) {
            await writeBuf(buildFrame(data, i));

            // 🔴 Windowed flow control is not optional on a large file. Without
            // it the firmware's receive buffer is overrun and it starts dropping
            // frames silently — observed at around 389 frames in, every time.
            if (i - (acks - base) >= window) {
              let last = acks, since = Date.now();
              while (i - (acks - base) >= window) {
                await wait(50);
                if (acks !== last) { last = acks; since = Date.now(); }
                else if (Date.now() - since > 8000) {
                  throw new Error(`gantry: upload stalled at frame ${i + 1}/${total}`);
                }
              }
            }
            if (onProgress) onProgress({ sent: i + 1, total, acked: acks - base });
          }

          await waitQuiet();
          sock.write('~M29\r\n', 'latin1');
          await wait(3000);

          if (start) {
            sock.write(Buffer.from(`~M23 ${remotePath}\r\n`, 'latin1'));
            await wait(2500);
          }
          sock.write('~M602\r\n', 'latin1');
          await wait(1200);

          end(null, { path: remotePath, bytes: data.length, frames: total, acks: acks - base });
        } catch (e) {
          end(e);
        }
      });
    }), UPLOAD_COOLDOWN_MS);
  }
}

// --- reply parsing ---------------------------------------------------------

const num = (b, re) => { const m = b.match(re); return m ? m.slice(1).map(Number) : null; };
const str = (b, re) => { const m = b.match(re); return m ? m[1].trim() : null; };

function parseStatus(raw) {
  const noz = num(raw, /T0:\s*([\d.]+)\s*\/\s*([\d.]+)/);
  const bed = num(raw, /B:\s*([\d.]+)\s*\/\s*([\d.]+)/);
  const prog = num(raw, /SD printing byte\s+(\d+)\s*\/\s*(\d+)/);
  const pos = raw.match(/X:(-?\d[\d.]*)\s+Y:(-?\d[\d.]*)\s+Z:(-?\d[\d.]*)/);
  return {
    machineStatus: str(raw, /MachineStatus:\s*(\S+)/),
    moveMode: str(raw, /MoveMode:\s*(\S+)/),
    nozzle: noz ? { current: noz[0], target: noz[1] } : null,
    bed: bed ? { current: bed[0], target: bed[1] } : null,
    progress: prog
      ? { current: prog[0], total: prog[1], pct: prog[1] > 0 ? Math.round(prog[0] / prog[1] * 100) : 0 }
      : null,
    position: pos ? { x: +pos[1], y: +pos[2], z: +pos[3] } : null,
    raw,
  };
}

function parseInfo(raw) {
  const dims = raw.match(/X:\s*(\d+)\s+Y:\s*(\d+)\s+Z:\s*(\d+)/);
  return {
    name: str(raw, /Machine Name:\s*(.+)/),
    type: str(raw, /Machine Type:\s*(.+)/),
    firmware: str(raw, /Firmware:\s*(\S+)/),
    serial: str(raw, /SN:\s*(\S+)/),
    build: dims ? { x: +dims[1], y: +dims[2], z: +dims[3] } : null,
    tools: str(raw, /Tool Count:\s*(\d+)/),
    raw,
  };
}

module.exports = { Printer, parseStatus, parseInfo, DEFAULT_PORT, CHUNK };
