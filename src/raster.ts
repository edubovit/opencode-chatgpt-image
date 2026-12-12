const pngSignature = Buffer.from("89504e470d0a1a0a", "hex")
const bitDepths: Record<number, readonly number[]> = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
}

export function validPng(bytes: Buffer): boolean {
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(pngSignature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return false
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff
    || !bitDepths[bytes[25]!]?.includes(bytes[24]!)
    || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28]! > 1) return false
  let offset = 33
  let hasData = false
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString("latin1", offset + 4, offset + 8)
    if (length > bytes.length - offset - 12 || type === "IHDR") return false
    offset += length + 12
    if (type === "IDAT" && length > 0) hasData = true
    if (type === "IEND") return length === 0 && offset === bytes.length && hasData
  }
  return false
}

// Inputs can include extended containers. Generated files must additionally
// contain a JPEG scan or a complete still WebP payload before we save them.
export function referenceMime(bytes: Buffer) {
  if (validPng(bytes)) return "image/png"
  if (bytes.length >= 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9) {
    return "image/jpeg"
  }
  if (bytes.length >= 26 && bytes.toString("latin1", 0, 4) === "RIFF"
    && bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString("latin1", 8, 12) === "WEBP"
    && ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("latin1", 12, 16))
    && bytes.readUInt32LE(16) > 0 && bytes.readUInt32LE(16) <= bytes.length - 20) {
    return "image/webp"
  }
}

export function generatedRasterMime(bytes: Buffer) {
  const mime = referenceMime(bytes)
  if (mime === "image/jpeg" && !hasJpegScan(bytes)) return
  if (mime === "image/webp" && !hasWebpFrame(bytes)) return
  return mime
}

function hasJpegScan(bytes: Buffer): boolean {
  let offset = 2
  let hasFrame = false
  let hasData = false
  let scanning = false
  while (offset < bytes.length) {
    if (scanning) {
      const marker = bytes.indexOf(0xff, offset)
      if (marker < 0) return false
      if (marker > offset) hasData = true
      offset = marker
    }
    if (bytes[offset++] !== 0xff) return false
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === undefined) return false
    if (scanning && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
      if (marker === 0) hasData = true
      continue
    }
    scanning = false
    if (marker === 0xd9) return offset === bytes.length && hasData
    if (marker === 0 || marker === 0xd8 || marker === 1 || (marker >= 0xd0 && marker <= 0xd7)
      || offset + 2 > bytes.length) return false
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || length > bytes.length - offset) return false
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 11 || length !== 8 + 3 * bytes[offset + 7]!
        || !bytes.readUInt16BE(offset + 3) || !bytes.readUInt16BE(offset + 5)) return false
      hasFrame = true
    }
    if (marker === 0xda) {
      if (!hasFrame || length < 8 || length !== 6 + 2 * bytes[offset + 2]!) return false
      scanning = true
    }
    offset += length
  }
  return false
}

function hasWebpFrame(bytes: Buffer): boolean {
  let offset = 12
  let hasData = false
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString("latin1", offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + length
    if (end + (length % 2) > bytes.length || (length % 2 && bytes[end] !== 0)) return false
    if (type === "VP8X" && (offset !== 12 || length !== 10)) return false
    if (type === "VP8 " || type === "VP8L") {
      if (hasData) return false
      if (type === "VP8 " && (length <= 10 || (bytes[start]! & 1) !== 0
        || bytes.toString("hex", start + 3, start + 6) !== "9d012a"
        || !(bytes.readUInt16LE(start + 6) & 0x3fff) || !(bytes.readUInt16LE(start + 8) & 0x3fff))) return false
      if (type === "VP8L" && (length <= 5 || bytes[start] !== 0x2f || (bytes[start + 4]! & 0xe0) !== 0)) return false
      hasData = true
    }
    offset = end + (length % 2)
  }
  return offset === bytes.length && hasData
}
