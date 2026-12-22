// Adapted from vercel/react-tweet#229 (17395c7), MIT. See react-tweet.LICENSE.
// Preserve the widget's order of operations, including the range call on each iteration.
export function embedParams(id: string) {
  let seed = 9
  for (const c of id) seed = Math.imul(seed ^ c.charCodeAt(0), 9 ** 9)
  seed ^= seed >>> 9
  const rand = () => {
    let h = (seed += 0x6d2b79f5)
    h = Math.imul(h ^ (h >>> 15), h | 1)
    h ^= h + Math.imul(h ^ (h >>> 7), h | 61)
    return ((h ^ (h >>> 14)) >>> 0) / 2 ** 32
  }
  const byte = () => Math.floor(rand() * 256)
  const range = (lo: number, hi: number) => Number(((byte() * (hi - lo)) / 255 + lo).toFixed(2))

  const params: Record<string, string> = {}
  for (let i = 0; i < range(4, 10); i++) {
    const name = rand().toString(36).slice(2, 8)
    const digits =
      String(Number(id) * byte())
        .slice(-range(7, 15))
        .split('e')[0] || '-1'
    const reversed = digits.split('').toReversed().join('').replace(/0/g, '')
    params[name] = (Number(reversed) * Math.PI).toString(36).replace('.', '8')
  }
  return params
}
