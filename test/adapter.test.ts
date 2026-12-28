import { readFileSync } from 'node:fs'

import { createMemoryState } from '@chat-adapter/state-memory'
import { AdapterRateLimitError, AuthenticationError } from '@chat-adapter/shared'
import { Card, CardText, Chat, LinkButton, NotImplementedError } from 'chat'
import type { Message, Thread } from 'chat'
import { afterEach, expect, test, vi } from 'vitest'

import { createGalantisAdapter, problemOf } from '../src/index.ts'
import type { GalantisAdapterConfig } from '../src/index.ts'
import { VERSION } from '../src/api.ts'
import { forWhatsApp } from '../src/format.ts'
import { api, contact, emailCame, event, EVENT, failure, KEY, mail, MAIL, queued, refused, SECRET, signed, webhook, whatsAppCame } from './world.ts'

type Answers = Parameters<typeof api>[0]
type Handler = (thread: Thread, message: Message) => Promise<unknown>
const worlds: ReturnType<typeof api>[] = []
afterEach(() => {
  vi.useRealTimers()
  expect(worlds.splice(0).flatMap(({ faults }) => faults)).toEqual([])
})

/** A bot as in the README. `state` is given where a second process takes over. */
function bot(answers: Answers, handler: Handler = (thread) => thread.post('Yes, they have it.'), config: GalantisAdapterConfig = {}, state = createMemoryState()) {
  const engine = api({ showReceivedMessage: () => mail(), showEvent: () => event(), showContact: () => contact(), sendMessage: () => queued(), ...answers })
  worlds.push(engine)
  const galantis = createGalantisAdapter({ apiKey: KEY, webhookSecret: SECRET, fetch: engine.fetch, ...config })
  const chat = new Chat({ userName: 'bot', adapters: { galantis }, state, logger: 'silent' })
  const errors: unknown[] = []
  const seen: Message[] = []
  chat.onDirectMessage(async (thread, message) => {
    seen.push(message)
    await handler(thread, message).catch((error) => errors.push(error))
  })
  const receive = async (request: Request) => {
    const tasks: Promise<unknown>[] = []
    const { status } = await chat.webhooks.galantis(request, { waitUntil: (task) => void tasks.push(task) })
    await Promise.all(tasks)
    return status
  }
  return { ...engine, chat, galantis, state, errors, seen, receive }
}

test('an email is answered in its own thread, with the new words alone given to the bot', async () => {
  const { receive, seen, sends } = bot({ showReceivedMessage: () => mail({ headers: { References: '<shop-1@x> <shop-2@x>' } }) })
  expect(await receive(emailCame())).toBe(200)
  expect(seen[0]).toMatchObject({ text: 'Can you leave it with the neighbours?', author: { userId: 'ada@example.com', fullName: 'Ada', isMe: false } })
  expect(sends()[0]!.body).toEqual({
    to: 'ada@example.com', channel: 'email', category: 'transactional', subject: 'Re: My order 1001', text: 'Yes, they have it.',
    reply_to: 'help@k7m2q9x4.example.com',
    headers: { 'Auto-Submitted': 'auto-replied', 'In-Reply-To': '<ada-1@example.com>', References: '<shop-1@x> <shop-2@x> <ada-1@example.com>' },
  })
})

test('the next email of the thread has the same thread, also in another process, and by the message it answers', async () => {
  const own = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4aaa'
  const first = bot({ sendMessage: () => queued(own) })
  await first.receive(emailCame())
  const other = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a11'
  const later = (more: object) => bot({ showReceivedMessage: () => mail({ id: other, ...more }) }, undefined, {}, first.state)
  // The program of the person gives the whole chain, or only the message it answers, which nobody told us.
  const chain = later({ headers: { 'Message-ID': '<ada-2@x>', References: '<ada-1@example.com> <engine@x>' } })
  await chain.receive(emailCame(other))
  expect(chain.seen[0]!.threadId).toBe(first.seen[0]!.threadId)
  const third = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a12'
  const known = later({ id: third, headers: { 'Message-ID': '<ada-3@x>', 'In-Reply-To': '<engine@x>' } })
  await known.receive(emailCame(third, { answers_message_id: own }))
  expect(known.seen[0]!.threadId).toBe(first.seen[0]!.threadId)
  // Somebody else who answers it gets a thread of his own: he never reads what Ada wrote.
  const fourth = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a13'
  const bob = later({ id: fourth, from: { address: 'bob@example.com', name: null }, headers: { References: '<ada-1@example.com>' } })
  await bob.receive(emailCame(fourth, { answers_message_id: own }))
  expect(bob.seen[0]!.threadId).not.toBe(first.seen[0]!.threadId)
  expect(bob.sends()[0]!.body.to).toBe('bob@example.com')
})

test('a delivery that comes again gives no second answer, also after an hour and in another process', async () => {
  const first = bot({})
  await first.receive(emailCame())
  await first.receive(emailCame())
  expect(first.sends()).toHaveLength(1)
  vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ['Date'] })
  const second = bot({}, undefined, {}, first.state)
  expect(await second.receive(emailCame())).toBe(200)
  expect(second.seen).toHaveLength(0)
  expect(second.sends()).toHaveLength(0)
})

test('where the memory was lost, the answer has the key of the first one', async () => {
  const keys = []
  for (const words of ['One answer.', 'Other words.']) {
    const { receive, sends } = bot({}, (thread) => thread.post(words))
    await receive(emailCame())
    keys.push(sends()[0]!.key)
  }
  expect(keys[1]).toBe(keys[0])
})

test('two posts have two keys, and other words under a used key are told as already answered', async () => {
  const two = bot({}, async (thread) => { await thread.post('OK'); await thread.post('OK') })
  await two.receive(emailCame())
  expect(new Set(two.sends().map(({ key }) => key)).size).toBe(2)
  const used = bot({ sendMessage: () => failure(409, 'conflict', 'This key was used.', 'Use another.', 'idempotency_key_reused') })
  await used.receive(emailCame())
  expect(used.sends()).toHaveLength(1)
  expect(problemOf(used.errors[0])).toMatchObject({ code: 'already_answered', sent: 'no' })
})

test('a WhatsApp message is answered to its number', async () => {
  const { receive, seen, sends } = bot({}, (thread) => thread.post({ markdown: '**Yes**, see [the order](https://x.example/1)' }))
  await receive(whatsAppCame('Has it left?'))
  expect(seen[0]).toMatchObject({ text: 'Has it left?', author: { userId: '+31612345678', fullName: 'Ada' } })
  expect(sends()[0]!.body).toEqual({
    to: '+31612345678', channel: 'whatsapp', category: 'transactional', text: '*Yes*, see the order: https://x.example/1',
  })
})

test('outside the 24 hours the bot is told why, and after the cure the same event is answered once', async () => {
  let open = false
  const old = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4abb'
  const { receive, errors, sends } = bot({
    sendMessage: (_, times) => (open ? queued() : refused(old, 'whatsapp_window_closed', 'Send an approved template.', times === 1 ? 0 : 90_000)),
  })
  await receive(whatsAppCame('Hi'))
  expect(sends()).toHaveLength(1)
  expect(problemOf(errors[0])).toEqual({
    code: 'whatsapp_window_closed', reason: expect.stringContaining('whatsapp_window_closed'), fix: 'Send an approved template.',
    docsUrl: 'https://www.galantis.com/engine/messaging/errors', messageId: old, sent: 'no',
  })
  expect((errors[0] as Error).message).toContain('Send an approved template.')
  open = true
  vi.useFakeTimers({ now: Date.now() + 60 * 60 * 1000, toFake: ['Date'] })
  await receive(whatsAppCame('Hi'))
  expect(sends()).toHaveLength(2)
  await receive(whatsAppCame('Hi'))
  expect(sends()).toHaveLength(2)
})

test('after a cure other words get through too, as a model writes them, and then the event is answered for good', async () => {
  for (const wait of [1_000, 3_600_000]) {
    let open = false
    let words = 0
    const { receive, sends, errors } = bot(
      { sendMessage: () => (open ? queued() : refused(crypto.randomUUID(), 'whatsapp_window_closed', 'Send a template.')) },
      (thread) => thread.post(`Answer ${(words += 1)}`),
    )
    await receive(whatsAppCame('Hi'))
    open = true
    vi.useFakeTimers({ now: Date.now() + 3_600_000 + wait, toFake: ['Date'] })
    await receive(whatsAppCame('Hi'))
    expect(errors).toHaveLength(1)
    expect(sends()).toHaveLength(2)
    vi.setSystemTime(Date.now() + 3_600_000)
    await receive(whatsAppCame('Hi'))
    expect(sends()).toHaveLength(2)
    vi.useRealTimers()
  }
})

test('a post that is made again after a refusal ends the event too', async () => {
  let refuse = true
  const { receive, sends } = bot(
    { sendMessage: () => (refuse ? refused(crypto.randomUUID(), 'whatsapp_window_closed', 'Send a template.') : queued()) },
    async (thread) => { await thread.post('One').catch(() => (refuse = false)); await thread.post('Two') },
  )
  await receive(whatsAppCame('Hi'))
  vi.useFakeTimers({ now: Date.now() + 3_600_000, toFake: ['Date'] })
  await receive(whatsAppCame('Hi'))
  expect(sends().map(({ body }) => body.text)).toEqual(['One', 'Two'])
})

test('a refusal of yesterday under the same key does not stop a message whose cause is cured', async () => {
  const { receive, sends, errors } = bot({
    sendMessage: (_, times) => (times === 1 ? refused('0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4acc', 'sending_domain_unverified', 'Verify it.', 3_600_000) : queued()),
  })
  await receive(emailCame())
  expect(errors).toEqual([])
  expect(new Set(sends().map(({ key }) => key)).size).toBe(2)
})

test('no clear answer: the same call with the same key, and the bot is told that it is not known', async () => {
  const { receive, sends, errors, galantis, seen } = bot({ sendMessage: (_, times) => (times < 4 ? new Error('socket') : queued()) })
  await receive(emailCame())
  expect(sends()).toHaveLength(3)
  expect(problemOf(errors[0])).toMatchObject({ code: 'no_answer', sent: 'unknown' })
  await galantis.postMessage(seen[0]!.threadId, 'Yes, they have it.')
  expect(new Set(sends().map(({ key }) => key)).size).toBe(1)
})

test('words without a clear answer keep their key, also when the person wrote again in the meantime', async () => {
  let down = true
  const { receive, sends, galantis, seen } = bot({
    sendMessage: () => (down ? new Error('socket') : queued()),
    showReceivedMessage: ({ id }) => mail({ id, headers: { References: '<shop-1@x>' } }),
  }, (thread, message) => (message.id === MAIL ? thread.post('Yes, they have it.') : Promise.resolve()))
  await receive(emailCame())
  await receive(emailCame('0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4a11'))
  down = false
  await galantis.postMessage(seen[0]!.threadId, 'Yes, they have it.')
  expect(sends()).toHaveLength(4)
  expect(new Set(sends().map(({ key }) => key)).size).toBe(1)
})

test('an answer that waits for a yes of the project counts as given, and your log says where to say it', async () => {
  const review_url = 'https://console.engine.galantis.com/agents/approvals/1'
  const approval = { id: EVENT, expires_at: '2026-12-29T10:00:00Z', scheduled_at: null, review_url, message: 'A member has to say yes.' }
  const it = bot({ sendMessage: () => queued(undefined, { status: 'waiting_for_approval', channel: null, approval }) })
  const warned: unknown[][] = []
  vi.spyOn(it.chat, 'getLogger').mockReturnValue({ debug() {}, info() {}, error() {}, warn: (...said: unknown[]) => void warned.push(said) } as never)
  await it.receive(await emailCame())
  await it.receive(await emailCame())
  expect(it.errors).toEqual([])
  expect(it.sends()).toHaveLength(1)
  expect(JSON.stringify(warned)).toContain(review_url)
})

test('a fault in the call is not made again, and has the reason and the fix', async () => {
  const slow = bot({ sendMessage: () => failure(429, 'too_many_requests', 'Too many.', 'Wait 7 seconds.', undefined, { 'Retry-After': '7' }) })
  await slow.receive(emailCame())
  expect(slow.sends()).toHaveLength(1)
  expect(slow.errors[0]).toBeInstanceOf(AdapterRateLimitError)
  expect(slow.errors[0]).toMatchObject({ retryAfter: 7, problem: { fix: 'Wait 7 seconds.' } })
  const key = bot({ sendMessage: () => failure(401, 'unauthenticated', 'No such key.', 'Make a key.') })
  await key.receive(emailCame())
  expect(key.errors[0]).toBeInstanceOf(AuthenticationError)
})

test('a key and a secret can be functions, asked again for each call', async () => {
  let times = 0
  const { receive, calls } = bot({}, undefined, { apiKey: async () => `key-${(times += 1)}`, webhookSecret: async () => SECRET })
  await receive(emailCame())
  expect(calls.map(({ bearer }) => bearer)).toEqual(['Bearer key-1', 'Bearer key-2'])
})

test('a webhook without a true signature is refused before it is read', async () => {
  const { receive, calls } = bot({})
  const forged = emailCame()
  forged.headers.set('Galantis-Delivery-Id', MAIL)
  const data = { channel: 'email', received_mail_id: MAIL, route_id: MAIL }
  for (const request of [forged, webhook(3, data, { secret: 'other' }), webhook(3, data, { age: 301 }), signed('{', 'x', { secret: 'other' })])
    expect(await receive(request)).toBe(401)
  expect(calls).toEqual([])
  expect(await receive(signed('{"event":"webhook.test","data":{}}', 'x'))).toBe(200)
  expect(await receive(signed('{', 'x'))).toBe(400)
})

test('programs, forged, marked and unsubscribing emails get no answer', async () => {
  const left = [
    { headers: { 'Auto-Submitted': 'auto-replied' } }, { authentication: { spam: 'fail' } }, { authentication: { virus: 'none' } },
    { authentication: { dmarc: 'fail' } }, { opt_out: true }, { state: 'too_large', content: null },
  ]
  for (const one of left) {
    const { receive, seen } = bot({ showReceivedMessage: () => ({ body: { ...mail(one).body, ...('content' in one ? { content: null } : {}) } }) })
    expect(await receive(emailCame())).toBe(200)
    expect(seen).toHaveLength(0)
  }
  const strict = bot({ showReceivedMessage: () => mail({ authentication: { dmarc: 'none' } }) }, undefined, { accept: ({ authentication }) => authentication?.dmarc === 'pass' })
  await strict.receive(emailCame())
  expect(strict.seen).toHaveLength(0)
})

test('an email that can not be read now comes again, and is answered then', async () => {
  const { receive, sends } = bot({ showReceivedMessage: (_, times) => (times === 1 ? failure(403, 'forbidden', 'No right.', 'Use full access.') : mail()) })
  expect(await receive(emailCame())).toBe(503)
  expect(await receive(emailCame())).toBe(200)
  expect(sends()).toHaveLength(1)
})

test('a WhatsApp event is read by the id that is signed, whatever the header says', async () => {
  const signed = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4acc'
  const { receive, calls, seen } = bot({})
  await receive(whatsAppCame('Hi', 'wamid.1', { event_id: signed }))
  expect(calls.find(({ name }) => name === 'showEvent')!.id).toBe(signed)
  expect(seen).toHaveLength(1)
})

test('a WhatsApp event under the id of another event is not answered', async () => {
  const { receive, seen } = bot({ showEvent: () => event('wamid.other') })
  await receive(whatsAppCame('Hi'))
  expect(seen).toHaveLength(0)
})

test('a stream and a card go out as one message', async () => {
  const { receive, sends } = bot({}, async (thread) => {
    await thread.post((async function* () { yield 'Hello '; yield '**Ada**<script>x</script>' })())
    await thread.post(Card({ title: 'Order 1001', children: [CardText('On its way'), LinkButton({ url: 'https://x.example/1', label: 'Follow it' })] }))
  })
  await receive(emailCame())
  expect(sends()).toHaveLength(2)
  expect(sends()[0]!.body.html).toContain('Hello <strong>Ada</strong>')
  expect(sends()[0]!.body.html).not.toContain('<script>')
  expect(sends()[1]!.body.text).toContain('Order 1001')
  expect(sends()[1]!.body.html).toContain('<a href="https://x.example/1">Follow it</a>')
})

test('files go with an email, and are refused on WhatsApp', async () => {
  const file = { raw: 'Here it is.', files: [{ filename: 'a.txt', mimeType: 'text/plain', data: Buffer.from('hello') }] }
  const mailed = bot({}, (thread) => thread.post(file))
  await mailed.receive(emailCame())
  expect(mailed.sends()[0]!.body.attachments).toEqual([{ filename: 'a.txt', content: 'aGVsbG8=', content_type: 'text/plain' }])
  const chatted = bot({}, (thread) => thread.post(file))
  await chatted.receive(whatsAppCame('Hi'))
  expect(chatted.sends()).toHaveLength(0)
  expect(String(chatted.errors[0])).toContain('files by email')
  const read = bot({ showReceivedMessage: () => mail({ attachments: [{ id: MAIL, name: 'p.jpg', type: 'image/jpeg', size: 5, state: 'ready' }] }), downloadReceivedMessageAttachment: () => ({ bytes: 'photo' }) })
  await read.receive(emailCame())
  expect((await read.seen[0]!.attachments[0]!.fetchData!()).toString()).toBe('photo')
})

test('long words for WhatsApp go in parts, and a part that went out is not sent again', async () => {
  const long = `${'a'.repeat(3000)}\n\n${'b'.repeat(3000)}`
  expect(forWhatsApp(long).map(({ length }) => length)).toEqual([3000, 3000])
  const { receive, sends, seen, galantis } = bot(
    { sendMessage: (_, times) => (times === 2 ? failure(422, 'validation_failed', 'No.', 'Change it.') : queued()) }, (thread) => thread.post(long))
  await receive(whatsAppCame('Hi'))
  await galantis.postMessage(seen[0]!.threadId, long)
  expect(sends().map(({ body }) => body.text[0])).toEqual(['a', 'b', 'b'])
})

test('a bot can write first, and an answer to it comes in the same thread', async () => {
  const own = '0199a1b2-3c4d-7e5f-8a9b-0c1d2e3f4add'
  const { galantis, chat, receive, seen, sends } = bot({ sendMessage: () => queued(own), showReceivedMessage: () => mail({ headers: { 'In-Reply-To': '<engine@x>' } }) }, async () => {}, { replyTo: 'help@k7m2q9x4.example.com' })
  await chat.initialize()
  const threadId = await galantis.openDM('Ada@example.com')
  await galantis.postMessage(threadId, 'Your order 1001 is packed.')
  expect(sends()[0]!.body).toMatchObject({ to: 'ada@example.com', subject: 'Your order 1001 is packed.', headers: { 'Auto-Submitted': 'auto-generated' } })
  await receive(emailCame(MAIL, { answers_message_id: own }))
  expect(seen[0]!.threadId).toBe(threadId)
  await expect(galantis.openDM('ada')).rejects.toThrow('email address')
})

test('the version in the header is the version of the package', () => {
  expect(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version).toBe(VERSION)
})

test('what a channel can not do says so, and without a key or a secret nothing starts', async () => {
  const { galantis } = bot({})
  for (const call of ['editMessage', 'deleteMessage', 'addReaction', 'removeReaction'] as const)
    await expect(galantis[call]()).rejects.toBeInstanceOf(NotImplementedError)
  vi.stubEnv('GALANTIS_API_KEY', '')
  vi.stubEnv('GALANTIS_WEBHOOK_SECRET', '')
  expect(() => createGalantisAdapter()).toThrow('GALANTIS_API_KEY')
  expect(() => createGalantisAdapter({ apiKey: KEY })).toThrow('GALANTIS_WEBHOOK_SECRET')
  vi.unstubAllEnvs()
})
