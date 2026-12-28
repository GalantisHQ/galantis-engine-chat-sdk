import { AdapterError, AuthenticationError, extractFiles, toBuffer, ValidationError } from '@chat-adapter/shared'
import { Message, NotImplementedError } from 'chat'
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  FetchResult,
  FormattedContent,
  RawMessage,
  StreamChunk,
  ThreadInfo,
  WebhookOptions,
} from 'chat'

import { Api, fail, NAME, problemOf } from './api.ts'
import type { Json, Secret } from './api.ts'
import { forEmail, forWhatsApp, GalantisFormatConverter } from './format.ts'
import { hash, isSigned } from './signature.ts'

export type Channel = 'email' | 'whatsapp'

/** One conversation with one person. `root` is the first email of the thread; WhatsApp has one thread a number. */
export type GalantisThreadId =
  | { channel: 'email'; address: string; root: string }
  | { channel: 'whatsapp'; address: string }

/** What came in or went out, in one shape for both channels. */
export type GalantisRawMessage = {
  channel: Channel
  id: string
  threadId: string
  direction: 'in' | 'out'
  from: { address: string; name: string | null }
  /** The address of yours an email came in at. */
  to: string | null
  subject: string | null
  text: string
  at: string
  /** What the checks of a received email said. A `pass` of `dmarc` proves the domain, not the person. */
  authentication: Record<'dkim' | 'spf' | 'dmarc' | 'spam' | 'virus', 'pass' | 'fail' | 'none'> | null
  headers: { name: string; value: string }[]
  files: { id: string; name: string | null; type: string | null; size: number | null }[]
}

export type GalantisAdapterConfig = {
  /** An API key, or a function that gives one, asked again for each call. Left out: `GALANTIS_API_KEY`. */
  apiKey?: Secret
  /** The secret of your webhook endpoint, or a function that gives it. Left out: `GALANTIS_WEBHOOK_SECRET`. */
  webhookSecret?: Secret
  /** Checks a webhook in place of the secret. Throw, or give back nothing true, to refuse it. */
  webhookVerifier?: (request: Request, body: string) => unknown
  /** Who your emails are from, such as `Your Shop <help@news.yourshop.com>`. Left out: `GALANTIS_FROM`, else your default sender. */
  from?: string
  /** Where answers to your emails go. Left out, it is the address the person wrote to. */
  replyTo?: string
  /** Which received messages your bot may read, on top of what is always left out. */
  accept?: (message: GalantisRawMessage) => boolean | Promise<boolean>
  userName?: string
  /** The address of the API, for a test. */
  baseUrl?: string
  fetch?: typeof fetch
}

/** What a reply needs to know of a thread, kept in the state of Chat SDK. */
type Thread = {
  /** The received message that is being answered. With the number of the post it makes the key of a call. */
  turn: string
  posts: number
  seen?: string
  subject?: string
  replyTo?: string
  references?: string[]
  /** A refusal sent nothing, so the next call may have a key of its own. */
  refused?: string
  /** A call without a clear answer. The same words go out with the same key. */
  unclear?: { key: string; words: string }
  /** How many parts of these words went out. */
  half?: { words: string; done: number }
}

const DAY = 24 * 60 * 60 * 1000
const KEPT = 90 * DAY
const text = new TextEncoder()
const encode = (words: string) =>
  btoa(String.fromCharCode(...text.encode(words))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const decode = (part: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), (sign) => sign.charCodeAt(0)))
const bare = (address: string) => (/<([^<>]+)>\s*$/.exec(address)?.[1] ?? address).trim().toLowerCase()
const ids = (value: string | undefined) => value?.match(/<[^<>\s]+>/g) ?? []
const headerOf = (headers: GalantisRawMessage['headers'], name: string) =>
  headers.find((one) => one.name.toLowerCase() === name)?.value

export class GalantisAdapter implements Adapter<GalantisThreadId, GalantisRawMessage> {
  readonly name = NAME
  readonly userName: string
  /** Chat SDK keeps the messages of a thread itself: Engine keeps no thread. */
  readonly persistThreadHistory = true

  readonly #config: GalantisAdapterConfig
  readonly #secret: Secret | undefined
  readonly #from: string | undefined
  readonly #api: Api
  readonly #converter = new GalantisFormatConverter()
  readonly #busy = new Map<string, Promise<unknown>>()
  #chat: ChatInstance | null = null

  constructor(config: GalantisAdapterConfig = {}) {
    const env = globalThis.process?.env ?? {}
    const apiKey = config.apiKey || env.GALANTIS_API_KEY
    if (!apiKey) throw new ValidationError(NAME, 'Set `GALANTIS_API_KEY`, or give `apiKey`.')
    this.#secret = config.webhookSecret || env.GALANTIS_WEBHOOK_SECRET
    if (!this.#secret && !config.webhookVerifier)
      throw new ValidationError(NAME, 'Set `GALANTIS_WEBHOOK_SECRET`, or give `webhookSecret`: without it anybody can write to your bot.')
    this.#config = config
    this.#from = config.from || env.GALANTIS_FROM
    this.userName = config.userName ?? 'bot'
    this.#api = new Api(apiKey, config.baseUrl, config.fetch)
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.#chat = chat
  }

  // ── Threads ──────────────────────────────────────────────────────────────

  encodeThreadId(id: GalantisThreadId): string {
    const start = `${NAME}:${id.channel}:${encode(id.address)}`
    return id.channel === 'email' ? `${start}:${encode(id.root)}` : start
  }

  decodeThreadId(threadId: string): GalantisThreadId {
    const [name, channel, address, root, ...more] = threadId.split(':')
    if (name === NAME && address && more.length === 0) {
      if (channel === 'email' && root) return { channel, address: decode(address), root: decode(root) }
      if (channel === 'whatsapp' && root === undefined) return { channel, address: decode(address) }
    }
    throw new ValidationError(NAME, `This is no thread of ${NAME}: ${threadId}`)
  }

  channelIdFromThreadId(threadId: string): string {
    return threadId.split(':').slice(0, 3).join(':')
  }

  /** Each thread is with one person. */
  isDM(threadId: string): boolean {
    this.decodeThreadId(threadId)
    return true
  }

  /** Starts a thread with an email address, or with a phone number with a plus sign and its country code. */
  async openDM(userId: string): Promise<string> {
    if (/^\+[1-9]\d{6,14}$/.test(userId)) return this.encodeThreadId({ channel: 'whatsapp', address: userId })
    if (/^[^\s@<>]+@[^\s@<>]+$/.test(userId))
      return this.encodeThreadId({ channel: 'email', address: userId.toLowerCase(), root: crypto.randomUUID() })
    throw new ValidationError(NAME, 'Give an email address, or a phone number such as +31612345678.')
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { channel, address } = this.decodeThreadId(threadId)
    return { id: threadId, channelId: this.channelIdFromThreadId(threadId), isDM: true, metadata: { channel, address } }
  }

  async fetchMessages(): Promise<FetchResult<GalantisRawMessage>> {
    return { messages: [] }
  }

  // ── In ───────────────────────────────────────────────────────────────────

  async handleWebhook(request: Request, options?: WebhookOptions): Promise<Response> {
    const chat = this.#ready()
    const answer = (status: number) => new Response(null, { status })
    const body = new Uint8Array(await request.clone().arrayBuffer())
    const words = new TextDecoder().decode(body)
    if (!(await this.#isOurs(request, body, words))) return answer(401)

    let event: Json
    try {
      event = JSON.parse(words)
    } catch {
      return answer(400)
    }
    // Any other event is taken and left. The id is read from what was signed, never from a header.
    const seen = event?.data?.received_mail_id ?? event?.data?.provider_message_id
    if (event?.event !== 'message.received') return answer(200)
    if (typeof seen !== 'string') {
      if (event.data?.type) chat.getLogger(NAME).error('This key may not read who wrote. Make one with full access.')
      return answer(200)
    }

    // An event can come again for days, and Chat SDK remembers a message for minutes.
    const state = chat.getState()
    const mark = `${NAME}:seen:${seen}`
    if (!(await state.setIfNotExists(mark, 1, KEPT))) return answer(200)
    try {
      const raw = event.data.received_mail_id
        ? await this.#readEmail(event.data)
        : await this.#readWhatsApp(event, event.data.event_id ?? request.headers.get('Galantis-Event-Id'))
      if (raw && (await (this.#config.accept?.(raw) ?? true))) {
        await this.#begin(raw, mark)
        chat.processMessage(this, raw.threadId, this.parseMessage(raw), options)
      }
      return answer(200)
    } catch (error) {
      // Nothing was handed to the bot, so the event has to come again.
      await state.delete(mark)
      const problem = problemOf(error)
      chat.getLogger(NAME).error('A received message could not be read.', { problem: problem ?? String(error) })
      return answer(503)
    }
  }

  async #isOurs(request: Request, body: Uint8Array, words: string): Promise<boolean> {
    const { webhookVerifier } = this.#config
    if (webhookVerifier) {
      try {
        return Boolean(await webhookVerifier(request, words))
      } catch {
        return false
      }
    }
    const secret = typeof this.#secret === 'function' ? await this.#secret() : this.#secret
    return isSigned(request.headers, body, secret ?? '')
  }

  /** Reads the email of an event, or gives null where a bot must not answer. */
  async #readEmail(data: Json): Promise<GalantisRawMessage | null> {
    const mail = await this.#api.call({ path: `/messages/received/${encodeURIComponent(data.received_mail_id)}` })
    if (mail.state !== 'accepted' || mail.opt_out === true) return null
    const address = mail.from?.address?.toLowerCase()
    if (!address || !mail.content) throw new AuthenticationError(NAME, 'This key may not read who wrote. Make one with full access.')
    const { spam, virus, dmarc } = mail.authentication ?? {}
    const automatic = headerOf(mail.headers, 'auto-submitted')?.trim().toLowerCase()
    // A program wrote it, a check found something, somebody else sent it in this name, or it is our own.
    if (automatic !== undefined && automatic !== 'no') return null
    if (spam !== 'pass' || virus !== 'pass' || dmarc === 'fail') return null
    if (this.#from && address === bare(this.#from)) return null

    const own = ids(headerOf(mail.headers, 'message-id'))[0]
    const before = [...ids(headerOf(mail.headers, 'references')), ...ids(headerOf(mail.headers, 'in-reply-to'))]
    const root = before[0] ?? own ?? mail.id
    const answers = data.answers_message_id ?? mail.in_reply_to
    const known = answers ? await this.#ready().getState().get<string>(`${NAME}:sent:${answers}`) : null
    // Somebody else can answer an email that was forwarded to them: the thread stays with one person.
    const same = known !== null && this.decodeThreadId(known).address === address
    return {
      channel: 'email',
      id: mail.id,
      threadId: same ? known : this.encodeThreadId({ channel: 'email', address, root }),
      direction: 'in',
      from: { address, name: mail.from.name ?? null },
      to: mail.to?.address ?? null,
      subject: mail.content.subject ?? null,
      text: mail.content.reply_text ?? mail.content.text ?? '',
      at: mail.received_at,
      authentication: mail.authentication,
      headers: mail.headers,
      files: mail.attachments ?? [],
    }
  }

  /** The event of a WhatsApp message holds the words. Who wrote them stands on the contact. */
  async #readWhatsApp({ data }: Json, eventId: string | null): Promise<GalantisRawMessage | null> {
    if (['reaction', 'system', 'unsupported'].includes(data.type) || !eventId) return null
    const event = await this.#api.call({ path: `/events/${encodeURIComponent(eventId)}` })
    // An older event names its id in a header alone, which is not signed. The message in the body is.
    if (event.data?.provider_message_id !== data.provider_message_id || !event.contact_id) {
      this.#ready().getLogger(NAME).error('A WhatsApp message was left: its event names no person, or another message.')
      return null
    }
    const contact = await this.#api.call({ path: `/contacts/${encodeURIComponent(event.contact_id)}` })
    const address = contact.identities?.find((one: Json) => one.type === 'whatsapp_phone' && one.is_active)?.normalized_value
    if (!address) throw new AuthenticationError(NAME, 'WhatsApp gave no number for this person, or this key may not read it.')
    const { body, text, caption, title } = data.content ?? {}
    return {
      channel: 'whatsapp',
      id: data.provider_message_id,
      threadId: this.encodeThreadId({ channel: 'whatsapp', address }),
      direction: 'in',
      from: { address, name: data.display?.name ?? contact.display_name ?? null },
      to: null,
      subject: null,
      text: [body, text, caption, title].find((one) => typeof one === 'string') ?? '',
      at: event.occurred_at,
      authentication: null,
      headers: [],
      files: [],
    }
  }

  /** Remembers what an answer needs. A message that comes again gets the same keys again. */
  async #begin(raw: GalantisRawMessage, seen: string): Promise<void> {
    await this.#alone(raw.threadId, async () => {
      const last = await this.#thread(raw.threadId)
      // The same message again, after a refusal: other words then need another key than the refused ones.
      const { refused, half } = last?.turn === raw.id ? last : {}
      const thread: Thread = {
        turn: raw.id, posts: 0, seen, ...(last?.unclear ? { unclear: last.unclear } : {}), ...(refused ? { refused } : {}), ...(half ? { half } : {}),
      }
      if (raw.channel === 'email') {
        thread.subject = raw.subject ?? ''
        thread.replyTo = raw.to ?? ''
        const chain = [...ids(headerOf(raw.headers, 'references')), ...ids(headerOf(raw.headers, 'message-id'))]
        // The first one names the thread, the last ones the place in it.
        thread.references = chain.length > 10 ? [chain[0]!, ...chain.slice(-9)] : chain
      }
      await this.#keep(raw.threadId, thread)
    })
  }

  parseMessage(raw: GalantisRawMessage): Message<GalantisRawMessage> {
    const isMe = raw.direction === 'out'
    const { formatted, text } = this.#converter.parseIncoming(raw.text)
    return new Message({
      id: raw.id,
      threadId: raw.threadId,
      text,
      formatted,
      raw,
      author: {
        userId: raw.from.address,
        userName: raw.from.address,
        fullName: raw.from.name ?? raw.from.address,
        isBot: isMe,
        isMe,
      },
      metadata: { dateSent: new Date(raw.at), edited: false },
      attachments: raw.files.map((file) =>
        this.rehydrateAttachment({
          type: file.type?.startsWith('image/') ? 'image' : 'file',
          ...(file.name ? { name: file.name } : {}),
          ...(file.type ? { mimeType: file.type } : {}),
          ...(file.size === null ? {} : { size: file.size }),
          fetchMetadata: { message: raw.id, file: file.id },
        }),
      ),
    })
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const { message, file } = attachment.fetchMetadata ?? {}
    if (!message || !file) return attachment
    const path = `/messages/received/${encodeURIComponent(message)}/attachments/${encodeURIComponent(file)}`
    return { ...attachment, fetchData: () => this.#api.download(path) }
  }

  // ── Out ──────────────────────────────────────────────────────────────────

  async postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage<GalantisRawMessage>> {
    const to = this.decodeThreadId(threadId)
    const files = extractFiles(message)
    if (to.channel === 'whatsapp' && files.length > 0)
      throw new ValidationError(NAME, 'This adapter sends files by email alone. Put a link to the file in the message.')
    const attachments = await Promise.all(
      files.map(async ({ filename, mimeType, data }) => ({
        filename,
        content: (await toBuffer(data, { platform: NAME as never }))!.toString('base64'),
        ...(mimeType ? { content_type: mimeType } : {}),
      })),
    )
    return this.#alone(threadId, async () => {
      const thread = (await this.#thread(threadId)) ?? { turn: crypto.randomUUID(), posts: 0 }
      if (to.channel === 'whatsapp') {
        const parts = forWhatsApp(message)
        return this.#send(threadId, thread, parts.map((words) => ({
          to: to.address, channel: 'whatsapp', category: 'transactional', text: words,
        })))
      }
      const { text, html } = forEmail(message)
      const references = thread.references ?? (to.root.startsWith('<') ? [to.root] : [])
      const answering = references.length > 0
      const replyTo = this.#config.replyTo || thread.replyTo
      return this.#send(threadId, thread, [{
        to: to.address,
        channel: 'email',
        category: 'transactional',
        subject: subjectOf(thread.subject, answering, text),
        text,
        ...(html ? { html } : {}),
        ...(this.#from ? { from: this.#from } : {}),
        ...(replyTo ? { reply_to: replyTo } : {}),
        headers: {
          // Tells the program at the other end not to answer, so two of them never write to each other.
          'Auto-Submitted': answering ? 'auto-replied' : 'auto-generated',
          ...(answering ? { 'In-Reply-To': references.at(-1), References: references.join(' ') } : {}),
        },
        ...(attachments.length > 0 ? { attachments } : {}),
      }])
    })
  }

  /** Sends the parts of one post, and remembers each step before and after it. */
  async #send(threadId: string, thread: Thread, parts: Json[]): Promise<RawMessage<GalantisRawMessage>> {
    if (parts.length === 0 || parts.some(({ text }) => text.trim() === '')) throw new ValidationError(NAME, 'This message has no words.')
    const state = this.#ready().getState()
    const all = await hash(parts)
    let sent: Json = {}
    for (let at = thread.half?.words === all ? thread.half.done : 0; at < parts.length; at += 1) {
      const words = await hash(all, at)
      let key = thread.unclear?.words === words ? thread.unclear.key : await keyOf(thread.turn, thread.posts, thread.refused)
      thread.unclear = { key, words }
      await this.#keep(threadId, thread)
      try {
        sent = await this.#api.call({ method: 'POST', path: '/messages', body: parts[at]!, key })
        // A refusal is kept for its key. Once its cause is cured the same words have to get through:
        // nothing was sent for that key, so a key made of the refusal can't send twice.
        for (let more = 3; more > 0 && sent.status === 'refused' && isEarlier(sent); more -= 1) {
          key = await keyOf(key, sent.id)
          thread.unclear = { key, words }
          await this.#keep(threadId, thread)
          sent = await this.#api.call({ method: 'POST', path: '/messages', body: parts[at]!, key })
        }
      } catch (error) {
        if (problemOf(error)?.sent !== 'unknown') {
          delete thread.unclear
          await this.#keep(threadId, thread)
        }
        throw error
      }
      delete thread.unclear
      if (sent.status === 'refused') {
        thread.refused = sent.id
        await this.#keep(threadId, thread)
        // Once the cause is cured, the same event can be delivered again and answered.
        if (thread.seen && thread.posts === 0) await state.delete(thread.seen)
        const { reason, fix, docs_url } = sent.decision ?? {}
        fail(new AdapterError('', NAME, 'refused'), {
          code: reason ?? 'refused',
          reason: `Galantis Engine refused this message: ${reason ?? 'no reason given'}.`,
          fix: fix ?? null,
          docsUrl: docs_url ?? null,
          messageId: sent.id,
          sent: 'no',
        })
      }
      // The key of an AI app: the answer goes by itself once a member of the project says yes.
      if (sent.status === 'waiting_for_approval')
        this.#ready().getLogger(NAME).warn('This answer waits until an owner or admin of your project says yes. Give your bot a key that no AI app uses.', { review: sent.approval?.review_url })
      if (thread.refused && thread.seen) await state.set(thread.seen, 1, KEPT)
      delete thread.refused
      thread.posts += 1
      if (at + 1 < parts.length) thread.half = { words: all, done: at + 1 }
      else delete thread.half
      await this.#keep(threadId, thread)
      await state.set(`${NAME}:sent:${sent.id}`, threadId, KEPT)
    }
    const { channel, to, subject = null } = parts[0]!
    const words = parts.map((part) => part.text).join('\n\n')
    return {
      id: sent.id,
      threadId,
      raw: {
        channel, id: sent.id, threadId, direction: 'out', from: { address: this.#from ? bare(this.#from) : '', name: null },
        to, subject, text: words, at: new Date().toISOString(), authentication: null, headers: [], files: [],
      },
    }
  }

  /** An email or a WhatsApp message can't be changed once it left, so the whole answer goes in one. */
  async stream(threadId: string, chunks: AsyncIterable<string | StreamChunk>): Promise<RawMessage<GalantisRawMessage>> {
    let markdown = ''
    for await (const chunk of chunks) {
      if (typeof chunk === 'string') markdown += chunk
      else if (chunk.type === 'markdown_text') markdown += chunk.text
    }
    return this.postMessage(threadId, { markdown })
  }

  renderFormatted(content: FormattedContent): string {
    return this.#converter.fromAst(content)
  }

  /** Neither channel shows that a bot is writing. */
  async startTyping(): Promise<void> {}

  async editMessage(): Promise<never> {
    throw new NotImplementedError('A sent email or WhatsApp message can not be changed.', 'editMessage')
  }
  async deleteMessage(): Promise<never> {
    throw new NotImplementedError('A sent email or WhatsApp message can not be taken back.', 'deleteMessage')
  }
  async addReaction(): Promise<never> {
    throw new NotImplementedError('Galantis Engine sends no reactions.', 'addReaction')
  }
  async removeReaction(): Promise<never> {
    throw new NotImplementedError('Galantis Engine sends no reactions.', 'removeReaction')
  }

  // ── What is kept ─────────────────────────────────────────────────────────

  #ready(): ChatInstance {
    if (!this.#chat) throw new ValidationError(NAME, 'Give this adapter to `new Chat()` first.')
    return this.#chat
  }
  #thread(threadId: string): Promise<Thread | null> {
    return this.#ready().getState().get<Thread>(`${NAME}:thread:${threadId}`)
  }
  #keep(threadId: string, thread: Thread): Promise<void> {
    return this.#ready().getState().set(`${NAME}:thread:${threadId}`, thread, KEPT)
  }

  /** One post of a thread after the other: the number of a post is a part of its key. */
  async #alone<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const before = this.#busy.get(threadId)
    const now = (async () => {
      await before?.catch(() => undefined)
      return work()
    })()
    this.#busy.set(threadId, now)
    try {
      return await now
    } finally {
      if (this.#busy.get(threadId) === now) this.#busy.delete(threadId)
    }
  }
}

const keyOf = async (...parts: unknown[]) => `chat-sdk-${await hash(...parts)}`

/** Whether this is the answer to an earlier call with the same key: it is kept for 24 hours from that call. */
const isEarlier = ({ idempotency }: Json) =>
  Boolean(idempotency?.honoured_until) && Date.now() - (Date.parse(idempotency.honoured_until) - DAY) > 60_000

function subjectOf(subject: string | undefined, answering: boolean, words: string): string {
  const line = (subject ?? '').replace(/\s+/g, ' ').trim()
  if (answering && line) return (/^re\s*:/i.test(line) ? line : `Re: ${line}`).slice(0, 255)
  return (line || words.trim().split('\n')[0] || 'New message').slice(0, 120)
}
