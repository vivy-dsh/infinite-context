import { readSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'

// DSH writes one independent, checksummed Zstandard frame per durable batch.
// Walk the block lengths (RFC 8878 §3.1.1). Magic bytes may also occur in data.
const MAX = 64 * 1024 * 1024
function frameSize(b) {
  if (b.length < 5) return
  const flags = b[4]
  if (b.readUInt32LE() !== 0xfd2fb528 || (flags & 0x18) || !(flags & 4))
    throw Error('invalid DSH Zstandard frame')
  const single = (flags & 32) !== 0
  let pos = 5 + Number(!single) + [0, 1, 2, 4][flags & 3] + [Number(single), 2, 4, 8][flags >> 6]
  while (pos + 3 <= b.length) {
    const header = b.readUIntLE(pos, 3)
    const kind = (header >> 1) & 3
    if (kind === 3) throw Error('invalid Zstandard block')
    pos += 3 + (kind === 1 ? 1 : header >> 3)
    if (header & 1) return pos + 4 <= b.length ? pos + 4 : undefined
  }
}

export function bytesAt(fd, offset, count) {
  const buf = Buffer.allocUnsafe(count)
  for (let n = 0; n < count;) {
    const got = readSync(fd, buf, n, count - n, offset + n)
    if (!got) throw Error('session log shortened')
    n += got
  }
  return buf
}

// Ignore only a physically incomplete final frame. Leave repair to DSH.
export function* frames(fd, offset, size) {
  let buf = Buffer.alloc(0)
  while (offset < size) {
    const n = frameSize(buf)
    if (n) {
      yield buf.subarray(0, n)
      offset += n
      buf = buf.subarray(n)
      continue
    }
    if (buf.length >= MAX) throw Error('oversize frame')
    const next = offset + buf.length
    if (next === size) return
    const extra = bytesAt(fd, next, Math.min(size - next, MAX - buf.length, Math.max(offset === 0 ? 4096 : 512 * 1024, buf.length)))
    buf = buf.length ? Buffer.concat([buf, extra]) : extra
  }
}

export function decode(frame) {
  const raw = zstdDecompressSync(frame, { maxOutputLength: MAX })
  if (raw.at(-1) !== 10) throw Error('incomplete JSONL record')
  return new TextDecoder('utf8', { fatal: true }).decode(raw.subarray(0, -1)).split('\n').map(line => JSON.parse(line))
}
