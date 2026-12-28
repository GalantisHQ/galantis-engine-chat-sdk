/** How many seconds may lie between the signature and now. */
const TOLERANCE = 300

const text = new TextEncoder()
const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * Whether Galantis Engine sent this: a `v1` is the HMAC-SHA256 of `<t>.<delivery id>.<raw body>` with
 * the secret of the endpoint. While a new secret replaces an old one there are two, and one is enough.
 */
export async function isSigned(headers: Headers, body: Uint8Array, secret: string): Promise<boolean> {
  const delivery = headers.get('Galantis-Delivery-Id') ?? ''
  const parts = (headers.get('Galantis-Signature') ?? '').split(',').map((part) => part.trim())
  const times = parts.filter((part) => part.startsWith('t='))
  const signatures = parts.filter((part) => /^v1=[0-9a-f]{64}$/.test(part))
  const time = times[0]?.slice(2) ?? ''
  if (times.length !== 1 || !/^\d{1,12}$/.test(time)) return false
  if (signatures.length === 0 || delivery === '' || secret === '') return false
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(time)) > TOLERANCE) return false

  const head = text.encode(`${time}.${delivery}.`)
  const signed = new Uint8Array(head.length + body.length)
  signed.set(head)
  signed.set(body, head.length)
  const key = await crypto.subtle.importKey('raw', text.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = hex(await crypto.subtle.sign('HMAC', key, signed))
  // Every signature, and every letter of each: the time it takes says nothing about what would fit.
  return signatures.filter((one) => equal(one.slice(3), expected)).length > 0
}

function equal(given: string, expected: string): boolean {
  let differs = given.length ^ expected.length
  for (let at = 0; at < expected.length; at += 1) differs |= given.charCodeAt(at) ^ expected.charCodeAt(at)
  return differs === 0
}

export const hash = async (...parts: unknown[]) =>
  hex(await crypto.subtle.digest('SHA-256', text.encode(JSON.stringify(parts)))).slice(0, 40)
