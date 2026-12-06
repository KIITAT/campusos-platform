/**
 * Strips location and other metadata from a photo before it is stored (P2-22c, D1381). A phone picture of a room
 * carries the place it was taken in its Exif block, which the hostel must not keep. No dependency: the two formats
 * are walked by hand.
 *
 * JPEG: every APP1 to APP15 segment (Exif and its GPS position among them) and every comment goes; the rest, from
 * the first scan on, is copied unchanged. PNG: the eXIf, tEXt, iTXt, zTXt and tIME chunks go.
 * Ceiling: Exif orientation goes with the block, so a phone photo may show rotated (NEW-249).
 */
export class BadImage extends Error {}

export function stripImageMetadata(bytes: Uint8Array, type: 'image/png' | 'image/jpeg'): Uint8Array {
  return type === 'image/jpeg' ? stripJpeg(bytes) : stripPng(bytes)
}

function stripJpeg(b: Uint8Array): Uint8Array {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new BadImage('not a JPEG')
  const out: number[][] = [[0xff, 0xd8]]
  let i = 2
  for (;;) {
    if (i + 1 >= b.length) throw new BadImage('the JPEG ends early')
    if (b[i] !== 0xff) throw new BadImage('the JPEG is damaged')
    const marker = b[i + 1]!
    if (marker === 0xff) {
      i++ // fill byte
      continue
    }
    if (marker === 0xda) {
      // Start of scan: the compressed image follows to the end, copied as it is.
      out.push(Array.from(b.subarray(i)))
      break
    }
    if (marker === 0xd9) {
      out.push([0xff, 0xd9])
      break
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push([0xff, marker])
      i += 2
      continue
    }
    if (i + 3 >= b.length) throw new BadImage('the JPEG ends early')
    const len = (b[i + 2]! << 8) | b[i + 3]!
    if (len < 2 || i + 2 + len > b.length) throw new BadImage('the JPEG is damaged')
    const drop = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe
    if (!drop) out.push(Array.from(b.subarray(i, i + 2 + len)))
    i += 2 + len
  }
  return Uint8Array.from(out.flat())
}

const PNG_DROP = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME'])

function stripPng(b: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [b.subarray(0, 8)]
  let i = 8
  while (i < b.length) {
    if (i + 12 > b.length) throw new BadImage('the PNG ends early')
    const len = ((b[i]! << 24) | (b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!) >>> 0
    const name = String.fromCharCode(b[i + 4]!, b[i + 5]!, b[i + 6]!, b[i + 7]!)
    const end = i + 12 + len
    if (end > b.length) throw new BadImage('the PNG ends early')
    if (!PNG_DROP.has(name)) parts.push(b.subarray(i, end))
    i = end
  }
  return Buffer.concat(parts)
}
