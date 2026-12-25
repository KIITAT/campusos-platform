/**
 * Takes the place, the date and every other hidden note out of a photo before it is stored (P2-39 d, D2925).
 * JPEG: walked marker by marker to the end of the image, later scans included; what follows the end of the image is
 * dropped. Kept: the image itself, a bare JFIF header, the Adobe colour marker, and the turning of the picture as a
 * new Exif block that holds that one number. PNG: only the chunks that draw the picture are kept.
 */
export class BadImage extends Error {}

export function cleanPhoto(bytes: Buffer, type: 'image/png' | 'image/jpeg'): Buffer {
  return type === 'image/jpeg' ? cleanJpeg(bytes) : cleanPng(bytes)
}

/** The turning (2 to 8) from an Exif block, or 1 when there is none or it cannot be read. */
function turning(exif: Buffer): number {
  const t = exif.subarray(6)
  const little = t.toString('latin1', 0, 2) === 'II'
  if (t.length < 8 || (!little && t.toString('latin1', 0, 2) !== 'MM')) return 1
  const u16 = (at: number) => (little ? t.readUInt16LE(at) : t.readUInt16BE(at))
  const at = little ? t.readUInt32LE(4) : t.readUInt32BE(4)
  if (at + 2 > t.length) return 1
  for (let i = 0, e = at + 2; i < u16(at) && e + 12 <= t.length; i++, e += 12) {
    if (u16(e) === 0x0112) return u16(e + 8) >= 2 && u16(e + 8) <= 8 ? u16(e + 8) : 1
  }
  return 1
}

/** An Exif block with the turning and nothing else. */
const turnBlock = (n: number) => Buffer.from([0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, n, 0, 0, 0, 0, 0, 0])

function cleanJpeg(b: Buffer): Buffer {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new BadImage('not a JPEG')
  const kept: Buffer[] = []
  let turn = 1
  let scans = 0
  let i = 2
  for (;;) {
    if (i + 1 >= b.length) throw new BadImage('the JPEG ends early')
    if (b[i] !== 0xff) throw new BadImage('the JPEG is damaged')
    const marker = b[i + 1]!
    if (marker === 0xff) { i++; continue }
    if (marker === 0xd9) break
    if (i + 3 >= b.length) throw new BadImage('the JPEG ends early')
    const end = i + 2 + b.readUInt16BE(i + 2)
    if (end < i + 4 || end > b.length) throw new BadImage('the JPEG is damaged')
    const name = b.toString('latin1', i + 4, Math.min(end, i + 10))
    if (marker === 0xe1 && name === 'Exif\0\0' && turn === 1) turn = turning(b.subarray(i + 4, end))
    const app = marker >= 0xe0 && marker <= 0xef
    const keep = app ? (marker === 0xe0 && name.startsWith('JFIF\0') && end - i === 18) || (marker === 0xee && name.startsWith('Adobe') && end - i === 16) : marker !== 0xfe
    if (keep) kept.push(b.subarray(i, end))
    i = end
    if (marker !== 0xda) continue
    scans++
    // The compressed picture runs to the next marker; FF00 and FFD0 to FFD7 belong to it.
    let j = i
    while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0 && b[j + 1] !== 0xff && !(b[j + 1]! >= 0xd0 && b[j + 1]! <= 0xd7))) j++
    if (j + 1 >= b.length) throw new BadImage('the JPEG ends early')
    kept.push(b.subarray(i, j))
    i = j
  }
  if (scans === 0) throw new BadImage('the JPEG holds no picture')
  return Buffer.concat([b.subarray(0, 2), ...(turn > 1 ? [turnBlock(turn)] : []), ...kept, Buffer.from([0xff, 0xd9])])
}

const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD', 'pHYs'])

function cleanPng(b: Buffer): Buffer {
  const kept: Buffer[] = [b.subarray(0, 8)]
  for (let i = 8; ; ) {
    if (i + 12 > b.length) throw new BadImage('the PNG ends early')
    const end = i + 12 + b.readUInt32BE(i)
    if (end > b.length) throw new BadImage('the PNG ends early')
    const name = b.toString('latin1', i + 4, i + 8)
    if (PNG_KEEP.has(name)) kept.push(b.subarray(i, end))
    if (name === 'IEND') return Buffer.concat(kept)
    i = end
  }
}
