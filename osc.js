// OSC receiver (Open Sound Control 1.0) over UDP, no dependency.
// parseOsc() decodes a packet into a list of { address, args } messages; bundles are flattened.
import dgram from 'node:dgram';

const pad4 = (n) => (n + 3) & ~3;

function readString(buf, pos) {
  const end = buf.indexOf(0, pos);
  if (pos >= buf.length || end < 0) throw new Error('unterminated OSC string');
  return [buf.toString('utf8', pos, end), Math.min(buf.length, pos + pad4(end - pos + 1))];
}
function need(buf, pos, n) { if (pos + n > buf.length) throw new Error('truncated OSC packet'); }

export function parseOsc(buf, depth = 0, out = []) {
  if (!buf.length) return out;
  if (buf[0] === 0x23) {                 // "#bundle": header, 8-byte time tag, then elements each preceded by its size
    if (depth > 8) throw new Error('OSC bundles nested too deep');
    const [head, start] = readString(buf, 0);
    if (head !== '#bundle') throw new Error('invalid OSC bundle');
    let pos = start + 8;
    while (pos < buf.length) {
      need(buf, pos, 4);
      const size = buf.readInt32BE(pos); pos += 4;
      if (size < 0) throw new Error('invalid OSC bundle');
      need(buf, pos, size);
      parseOsc(buf.subarray(pos, pos + size), depth + 1, out);
      pos += size;
    }
    return out;
  }
  if (buf[0] !== 0x2f) throw new Error('not an OSC message');
  let [address, pos] = readString(buf, 0);
  const args = [];
  if (pos < buf.length && buf[pos] === 0x2c) {      // some old senders leave out the type tag string
    let tags;
    [tags, pos] = readString(buf, pos);
    for (const t of tags.slice(1)) {
      switch (t) {
        case 'i': need(buf, pos, 4); args.push(buf.readInt32BE(pos)); pos += 4; break;
        case 'f': need(buf, pos, 4); args.push(buf.readFloatBE(pos)); pos += 4; break;
        case 's': case 'S': { let v; [v, pos] = readString(buf, pos); args.push(v); break; }
        case 'b': { need(buf, pos, 4); const n = buf.readInt32BE(pos); pos += 4; if (n < 0) throw new Error('invalid OSC blob'); need(buf, pos, n); args.push(Buffer.from(buf.subarray(pos, pos + n))); pos += pad4(n); break; }
        case 'h': need(buf, pos, 8); args.push(Number(buf.readBigInt64BE(pos))); pos += 8; break;
        case 'd': need(buf, pos, 8); args.push(buf.readDoubleBE(pos)); pos += 8; break;
        case 't': need(buf, pos, 8); args.push(null); pos += 8; break;
        case 'c': need(buf, pos, 4); args.push(String.fromCodePoint(buf.readUInt32BE(pos) & 0x10ffff)); pos += 4; break;
        case 'r': case 'm': need(buf, pos, 4); args.push(buf.readUInt32BE(pos)); pos += 4; break;
        case 'T': args.push(true); break;
        case 'F': args.push(false); break;
        case 'N': args.push(null); break;
        case 'I': args.push(Infinity); break;
        case '[': case ']': break;          // arrays: flattened
        default: throw new Error(`unknown OSC type "${t}"`);
      }
    }
  }
  out.push({ address, args });
  return out;
}

// Listens on a UDP port. allow: list of permitted IP addresses (empty = everyone).
// onMessages(messages, sender); onBad(reason, sender) for an unreadable packet.
export function startOsc({ port, allow, onMessages, onBad, onState }) {
  let sock = null;
  function listen() {
    sock = dgram.createSocket('udp4');          // no port sharing: a conflict must show
    sock.on('error', (e) => {
      const busy = e.code === 'EADDRINUSE';
      onState(false, busy ? `port ${port} is already taken by another program` : e.message);
      try { sock.close(); } catch {}
      setTimeout(listen, 5000).unref();        // the port may free up (quick restart, other program closed)
    });
    sock.on('message', (buf, rinfo) => {
      if (allow.length && !allow.includes(rinfo.address)) return;
      let msgs;
      try { msgs = parseOsc(buf); } catch (e) { return onBad(e.message, rinfo.address); }
      if (msgs.length) onMessages(msgs, rinfo.address);
    });
    sock.on('listening', () => onState(true, ''));
    sock.bind(port, '0.0.0.0');
  }
  listen();
  return { close() { try { sock.close(); } catch {} } };
}
