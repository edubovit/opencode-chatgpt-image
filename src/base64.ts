// Buffer.from accepts malformed base64. Check the alphabet and unused padding bits
// before allocating the decoded bytes, without re-encoding the entire image.
export function canonicalBase64Size(value: string): number | undefined {
  if (!value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return
  const tail = value.slice(-4)
  if (Buffer.from(tail, "base64").toString("base64") !== tail) return
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0
  return value.length / 4 * 3 - padding
}
