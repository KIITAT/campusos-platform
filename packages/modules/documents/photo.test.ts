/** `cleanPhoto` (P2-39 d, D2925) on images built from bytes: what is hidden in a photo goes, the picture stays. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BadImage, cleanPhoto } from './api/photo'

const seg = (marker: number, body: number[]) => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]
const jfif = seg(0xe0, [...Buffer.from('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0])
/** A big-endian Exif block that holds the turning and then `rest`. */
const exif = (turn: number, rest = '') =>
  seg(0xe1, [...Buffer.from('Exif\0\0'), 0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0, ...Buffer.from(rest)])
const scan = [...seg(0xda, [1, 2, 3]), 9, 0xff, 0, 9, 0xff, 0xd0, 9]
const jpeg = (turn: number, scans = scan) =>
  Buffer.from([0xff, 0xd8, ...jfif, ...exif(turn, 'GPSLatitude CameraMaker'), ...seg(0xfe, [...Buffer.from('a comment')]), ...seg(0xdb, [0, 1, 2, 3]), ...scans, 0xff, 0xd9])
const chunk = (name: string, data: number[]) => [0, 0, 0, data.length, ...Buffer.from(name), ...data, 0, 0, 0, 0]
const HIDDEN = ['GPSLatitude', 'CameraMaker', 'a comment']
const clean = (b: Buffer) => cleanPhoto(b, 'image/jpeg')

test('a photo loses the place, the camera and the comment', () => {
  const out = clean(jpeg(1))
  for (const text of HIDDEN) assert.ok(!out.includes(Buffer.from(text)), text)
})

test('a second photo behind the first is dropped', () => {
  assert.deepEqual(clean(Buffer.concat([jpeg(1), jpeg(1)])), clean(jpeg(1)))
})

test('a photo with several scans stays whole', () => {
  const input = jpeg(1, [...scan, ...seg(0xc4, [1, 2]), ...scan])
  const out = clean(input)
  assert.deepEqual(out.subarray(out.indexOf(Buffer.from([0xff, 0xda]))), input.subarray(input.indexOf(Buffer.from([0xff, 0xda]))))
})

test('the turning stays, and nothing else of the block', () => {
  const out = clean(jpeg(6))
  const at = out.indexOf(Buffer.from([0xff, 0xe1]))
  assert.equal(out.readUInt16BE(at + 2), 34)
  assert.equal(out.readUInt16BE(at + 28), 6)
  for (const text of HIDDEN) assert.ok(!out.includes(Buffer.from(text)), text)
  assert.ok(!clean(jpeg(1)).includes(Buffer.from('Exif')))
})

test('a cut-off or empty photo is refused', () => {
  const whole = jpeg(6)
  for (const length of [0, 1, 2, 3, 50, whole.length >> 1]) assert.throws(() => clean(whole.subarray(0, length)), BadImage, String(length))
  assert.throws(() => clean(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), BadImage)
})

test('a PNG keeps only the chunks that draw it', () => {
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])]
  const data = [...chunk('IDAT', [1, 2, 3, 4]), ...chunk('IEND', [])]
  const input = Buffer.from([...head, ...chunk('tEXt', [...Buffer.from('Comment\0secret place')]), ...data, ...Buffer.from('behind the end')])
  assert.deepEqual(cleanPhoto(input, 'image/png'), Buffer.from([...head, ...data]))
  assert.throws(() => cleanPhoto(input.subarray(0, 40), 'image/png'), BadImage)
})
