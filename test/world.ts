// A stand-in for the API that holds each request, answer and event against `contract.json`.
import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

import { Ajv2020 } from 'ajv/dist/2020.js'

type Json = Record<string, any>
export type Call = { name: string; id: string | undefined; body: any; key: string | null; bearer: string | null }
export type Answer = { status?: number; body?: Json; headers?: Record<string, string>; bytes?: string }

const contract: Json = JSON.parse(readFileSync(new URL('contract.json', import.meta.url), 'utf8'))
// The words of an email, which the description of the API leaves open.
const mailOf = structuredClone(contract.$defs.ReceivedMessageDetail)
Object.assign(mailOf.properties, {
  content: { type: ['object', 'null'], additionalProperties: false, required: ['subject', 'text', 'reply_text', 'reply_text_found', 'html', 'cut'],
    properties: { subject: {}, text: {}, reply_text: {}, reply_text_found: { type: 'boolean' }, html: {}, cut: {} } },
})
contract.operations.showReceivedMessage.responses['200'] = mailOf
const ajv = new Ajv2020({ strict: false, validateFormats: false })
const fits = (what: string, schema: Json, value: unknown) => {
  const check = ajv.compile({ ...schema, $defs: contract.$defs })
  if (!check(value)) throw new Error(`${what}: ${ajv.errorsText(check.errors)}`)
}

/** Has the form of a key and opens nothing. */
export const KEY = 'gk_eu1_0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a5b.not-a-key'
export const SECRET = 'whsec_not_a_secret'
export const MAIL = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a01'
export const EVENT = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a02'
export const CONTACT = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a03'

/** `answers` says per operation what the API answers. A mistake of the adapter ends in `faults`. */
export function api(answers: Record<string, (call: Call, times: number) => Answer | Error>) {
  const calls: Call[] = []
  const faults: string[] = []
  const kept = new Map<string, { body: unknown; answer: Answer }>()
  const fetcher = (async (input: string, init: RequestInit) => {
    try {
      const url = new URL(input)
      if (url.origin !== 'https://api.engine.galantis.com') throw new Error(`Not the API: ${url}`)
      const path = url.pathname.replace('/api/v1', '')
      const headers = new Headers(init.headers)
      const [name, one, match] = Object.entries<Json>(contract.operations)
        .filter(([, each]) => each.method === init.method)
        .map(([key, each]) => [key, each, path.match(new RegExp(`^${each.path.replace(/\{\w+\}/g, '([^/]+)')}$`))] as const)
        .find(([, , found]) => found) ?? [undefined, {} as Json, null]
      if (!name) throw new Error(`No operation ${init.method} ${path}`)
      if (headers.get('Galantis-Client') !== 'chat-sdk/1.0.1') throw new Error(`${name} without Galantis-Client`)
      const key = headers.get('Idempotency-Key')
      if (name === 'sendMessage' && !/^[\x21-\x7e]{8,128}$/.test(key ?? '')) throw new Error(`Key: ${key}`)
      const body = init.body ? JSON.parse(init.body as string) : undefined
      if (one.body) fits(name, one.body, body)
      const call = { name, id: match?.[1], body, key, bearer: headers.get('Authorization') }
      calls.push(call)
      // As the API does: the first answer to a key is given again for 24 hours, and never to other words.
      const first = key === null ? undefined : kept.get(key)
      if (first && first.body !== init.body)
        return Response.json(failure(409, 'conflict', 'This key was used.', 'Use another.', 'idempotency_key_reused').body, { status: 409 })
      const answer = first?.answer ?? answers[name]?.(call, calls.filter((each) => each.name === name).length)
      if (key !== null && !(answer instanceof Error) && (answer?.status ?? 200) < 300) kept.set(key, { body: init.body, answer: answer! })
      if (!answer) throw new Error(`The test gives no answer to ${name}`)
      if (answer instanceof Error) return Promise.reject(answer)
      const status = answer.status ?? 200
      if (answer.bytes !== undefined) return new Response(answer.bytes)
      fits(`${name} ${status}`, status >= 400 ? contract.$defs.Error : one.responses[status], answer.body)
      return Response.json(answer.body, { status, headers: answer.headers ?? {} })
    } catch (error) {
      faults.push((error as Error).message)
      return new Response('{}', { status: 400 })
    }
  }) as typeof fetch
  return { calls, faults, fetch: fetcher, sends: () => calls.filter(({ name }) => name === 'sendMessage') }
}

/** A webhook as Galantis Engine sends it. Each delivery has its own id, a repeated one too. */
export function webhook(version: 2 | 3, data: Json, { secret = SECRET, age = 0, event = EVENT }: { secret?: string; age?: number; event?: string | null } = {}) {
  const id = randomUUID()
  const envelope = { id, event: 'message.received', version, occurred_at: '2026-12-24T09:10:00Z', data }
  fits(`message.received.v${version}`, contract.events[`message.received.v${version}`], envelope)
  return signed(JSON.stringify(envelope), id, { secret, age, event })
}
export function signed(body: string, id: string, { secret = SECRET, age = 0, event = null as string | null } = {}) {
  const t = Math.floor(Date.now() / 1000) - age
  const v1 = createHmac('sha256', secret).update(`${t}.${id}.${body}`).digest('hex')
  return new Request('https://bot.example/webhooks/galantis', {
    method: 'POST',
    body,
    headers: {
      'Galantis-Signature': `t=${t},v1=${v1}`,
      'Galantis-Delivery-Id': id,
      'Galantis-Event': 'message.received',
      ...(event ? { 'Galantis-Event-Id': event } : {}),
    },
  })
}
export const emailCame = (id = MAIL, more: Json = {}) => webhook(3, { channel: 'email', received_mail_id: id, route_id: EVENT, ...more })
export const whatsAppCame = (words: string, id = 'wamid.1', more: Json = {}) =>
  webhook(2, { provider_message_id: id, raw_type: 'text', type: 'text', content: { body: words }, message_timestamp: 1, display: { name: 'Ada' }, ...more })

const HEADERS = { 'Message-ID': '<ada-1@example.com>' }
export const mail = ({ headers = {}, content = {}, authentication = {}, ...more }: Json = {}): Answer => ({
  body: {
    id: MAIL, channel: 'email', from: { address: 'ada@example.com', name: 'Ada' },
    to: { address: 'help@k7m2q9x4.example.com', channel_account_id: null }, type: 'email', preview: 'Your order 1001',
    opt_out: false, state: 'accepted', reply_window: null, in_reply_to: null, received_at: '2026-12-24T09:10:00Z',
    content: {
      subject: 'My order 1001', text: 'Can you leave it with the neighbours?\n\nOn 24 December, Your Shop wrote: old words',
      reply_text: 'Can you leave it with the neighbours?', reply_text_found: true, html: '<p>hidden order</p>', cut: [], ...content,
    },
    provider_message_id: null, event_id: EVENT, answers: null, webhook_deliveries: [],
    authentication: { dkim: 'pass', spf: 'pass', dmarc: 'pass', spam: 'pass', virus: 'pass', ...authentication },
    headers: Object.entries({ ...HEADERS, ...headers }).map(([name, value]) => ({ name, value })),
    attachments: [], ...more,
  },
})
export const event = (id = 'wamid.1'): Answer => ({
  body: {
    id: EVENT, name: 'message.received', version: 2, occurred_at: '2026-12-24T09:10:00Z', contact_id: CONTACT,
    data: { provider_message_id: id },
  },
})
export const contact = (phone: string | null = '+31612345678'): Answer => ({
  body: {
    id: CONTACT, environment: 'sandbox', first_name: 'Ada', last_name: null, display_name: 'Ada', country: null, locale: null,
    timezone: null, source: 'api', identities: phone === null ? [] : [{
      id: EVENT, type: 'whatsapp_phone', external_system: null, display_value: phone, normalized_value: phone, is_active: true,
      verified_at: null, first_seen_at: '2026-12-24T09:10:00Z', last_seen_at: '2026-12-24T09:10:00Z',
    }],
    identity_refusals: [], fields: {}, merged_into: null, archived_at: null, created_at: '2026-12-24T09:10:00Z', updated_at: '2026-12-24T09:10:00Z',
  },
})

/** `since` is how long ago, in milliseconds, the first call with this key was. */
export const queued = (id: string = randomUUID(), more: Json = {}, since = 0): Answer => ({
  status: 202,
  body: {
    id, status: 'queued', channel: 'email', channel_account_id: null,
    channel_choice: { picked: 'email', reason: 'named', skipped: [] },
    decision: { admitted: true, gate: null, reason: null, fix: null, docs_url: null, plan_url: null, country: null },
    idempotency: { applied: true, honoured_until: new Date(Date.now() - since + 24 * 60 * 60 * 1000).toISOString(), fix: null },
    magic_recipient: null, content_item_version: null, ...more,
  },
})
export const refused = (id: string, reason: string, fix: string, since = 0) =>
  queued(id, {
    status: 'refused',
    decision: { admitted: false, gate: 'window', reason, fix, docs_url: 'https://www.galantis.com/engine/messaging/errors', plan_url: null, country: null },
  }, since)
export const failure = (status: number, code: string, message: string, fix: string, rule?: string, headers = {}): Answer => ({
  status,
  headers,
  body: { error: {
    code, message, retryable: false, documentation_key: `errors.${code}`, fix, docs_url: 'https://www.galantis.com/engine/messaging/errors', plan_url: null,
    details: rule ? [{ pointer: '', rule, message, fix }] : [],
  } },
})
