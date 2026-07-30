#!/usr/bin/env python3
"""Transparent logging TCP proxy — how the framed protocol in src/frames.js was found.

Sit between the vendor's slicer and the printer, relay every byte untouched, and
write both directions to disk. Then point the slicer at THIS machine instead of
the printer and press "print". What lands in the capture directory is the exact
protocol, with no guessing.

    python3 ff-proxy.py --printer 192.0.2.10 [--listen 0.0.0.0:8899] [--out ./capture]

Then, on the machine running the slicer, set the printer's address to this host.
Most slicers let you add a printer by IP; some cache it, so add a new one rather
than editing the existing entry.

Each connection produces two files:

    conn1_c2p.bin   slicer -> printer   <- this is the protocol you want
    conn1_p2c.bin   printer -> slicer

Read the frames back with the parser you are writing, which is the fastest way to
know whether you have understood the format:

    node -e '
      const fs=require("fs"), {parseFrame,FRAME}=require("./src/frames");
      const b=fs.readFileSync("capture/conn1_c2p.bin");
      for(let o=0;o+FRAME<=b.length;o+=FRAME){
        const f=parseFrame(b.subarray(o,o+FRAME));
        if(f) console.log(f.index, f.length, f.crcValid);
      }'

⚠️ Plain TCP relay, no TLS, no auth — it is a debugging tool for a LAN. Do not
leave it running.
"""

import argparse
import os
import socket
import threading

p = argparse.ArgumentParser()
p.add_argument('--printer', required=True, help='printer address, optionally host:port')
p.add_argument('--listen', default='0.0.0.0:8899')
p.add_argument('--out', default='./capture')
a = p.parse_args()


def hostport(s, default_port=8899):
    if ':' in s:
        h, _, prt = s.rpartition(':')
        return h, int(prt)
    return s, default_port


LISTEN = hostport(a.listen)
PRINTER = hostport(a.printer)
os.makedirs(a.out, exist_ok=True)
log_path = os.path.join(a.out, 'proxy.log')
log = open(log_path, 'w')
lock = threading.Lock()
count = 0


def jlog(s):
    with lock:
        log.write(s + '\n')
        log.flush()
    print(s, flush=True)


def relay(src, dst, raw, tag):
    try:
        while True:
            d = src.recv(65536)
            if not d:
                break
            raw.write(d)
            raw.flush()
            dst.sendall(d)
            head = d[:48]
            jlog(f'[{tag}] {len(d):6d}B  {head.hex()[:64]:<64}  {head.decode("latin1", "replace")!r}')
    except Exception as e:
        jlog(f'[{tag}] end: {e}')
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except Exception:
            pass


srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(LISTEN)
srv.listen(4)
jlog(f'listening on {LISTEN[0]}:{LISTEN[1]} -> {PRINTER[0]}:{PRINTER[1]}, capturing to {a.out}')

while True:
    cli, addr = srv.accept()
    count += 1
    n = count
    jlog(f'=== connection {n} from {addr[0]}:{addr[1]} ===')
    try:
        pr = socket.socket()
        pr.connect(PRINTER)
    except Exception as e:
        jlog(f'connection {n}: could not reach the printer: {e}')
        cli.close()
        continue
    c2p = open(os.path.join(a.out, f'conn{n}_c2p.bin'), 'wb')
    p2c = open(os.path.join(a.out, f'conn{n}_p2c.bin'), 'wb')
    threading.Thread(target=relay, args=(cli, pr, c2p, f'C2P#{n}'), daemon=True).start()
    threading.Thread(target=relay, args=(pr, cli, p2c, f'P2C#{n}'), daemon=True).start()
