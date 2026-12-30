import {
  AdapterError,
  AdapterRateLimitError,
  AuthenticationError,
  NetworkError,
  parseRetryAfter,
  PermissionError,
  ResourceNotFoundError,
  ValidationError,
} from '@chat-adapter/shared'

export const NAME = 'galantis'
export const VERSION = '1.0.1'
const API = 'https://api.engine.galantis.com/api/v1'

/** A secret, or a function that gives it. A function is asked again for each call. */
export type Secret = string | (() => string | Promise<string>)

/** What went wrong, in the words of Galantis Engine. */
export type Problem = {
  code: string
  reason: string
  /** What to do about it. */
  fix: string | null
  docsUrl: string | null
  /** The refused message, to find it in the log of your project. */
  messageId: string | null
  /** `no`: nothing was sent. `unknown`: no clear answer came, so look in the log before you write other words. */
  sent: 'no' | 'unknown'
}

/** The problem behind an error of this adapter, or null for any other error. */
export const problemOf = (error: unknown): Problem | null =>
  error instanceof AdapterError ? ((error as { problem?: Problem }).problem ?? null) : null

export function fail(error: AdapterError, problem: Problem): never {
  const { reason, fix } = problem
  error.message = [reason, fix].filter(Boolean).join(' ')
  throw Object.assign(error, { problem })
}

export type Json = Record<string, any>
type Request = { method?: 'GET' | 'POST'; path: string; body?: Json; key?: string }

export class Api {
  readonly #secret: Secret
  readonly #base: string
  readonly #fetch: typeof fetch

  constructor(secret: Secret, base = API, fetcher: typeof fetch = (...call) => fetch(...call)) {
    this.#secret = secret
    this.#base = base.replace(/\/+$/, '')
    this.#fetch = fetcher
  }

  /** One call. A call with a key can be made again without a second message; it is, twice at most. */
  async call(request: Request): Promise<Json> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await (await this.#answer(request)).json()
      } catch (error) {
        const again = (error as { again?: boolean }).again === true
        if (!again || attempt === 3) throw error
        await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt))
      }
    }
  }

  async download(path: string): Promise<Buffer> {
    return Buffer.from(await (await this.#answer({ path })).arrayBuffer())
  }

  async #answer({ method = 'GET', path, body, key }: Request): Promise<Response> {
    const secret = typeof this.#secret === 'function' ? await this.#secret() : this.#secret
    if (!secret) throw new AuthenticationError(NAME, 'The function in `apiKey` gave no key.')
    let response: Response
    try {
      response = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${secret}`,
          'Galantis-Client': `chat-sdk/${VERSION}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(key ? { 'Idempotency-Key': key } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      })
    } catch {
      // The words of the fault are left out: they can hold a part of the call.
      return unclear('no_answer', 'Galantis Engine gave no answer.', method)
    }
    if (response.ok) return response
    return declined(response, method)
  }
}

function unclear(code: string, reason: string, method: string): never {
  const sending = method === 'POST'
  fail(Object.assign(new NetworkError(NAME), { again: true }), {
    code,
    reason,
    fix: sending
      ? 'It is not known whether the message was sent. Post the same words again: it goes out once at most.'
      : 'Try it again later.',
    docsUrl: null,
    messageId: null,
    sent: sending ? 'unknown' : 'no',
  })
}

async function declined(response: Response, method: string): Promise<never> {
  const { status, headers } = response
  const error: Json = (await response.json().catch(() => ({})))?.error ?? {}
  const details: Json[] = Array.isArray(error.details) ? error.details : []
  const rules = details.map(({ rule }) => rule)
  if (status >= 500 || (status === 409 && rules.includes('idempotency_in_flight')))
    return unclear(error.code ?? `http_${status}`, error.message ?? `Galantis Engine answered ${status}.`, method)

  const used = status === 409 && rules.includes('idempotency_key_reused')
  const problem: Problem = {
    code: used ? 'already_answered' : (rules.find(Boolean) ?? error.code ?? `http_${status}`),
    reason: used
      ? 'This message had an answer before, with other words.'
      : [error.message ?? `Galantis Engine answered ${status}.`, ...details.map(({ message }) => message)].filter(Boolean).join(' '),
    fix: used
      ? 'Look in the log of your project for what was sent. Nothing was sent now.'
      : (details.map(({ fix }) => fix).find(Boolean) ?? error.fix ?? null),
    docsUrl: error.docs_url ?? null,
    messageId: null,
    sent: 'no',
  }
  switch (status) {
    case 401:
      return fail(new AuthenticationError(NAME), problem)
    case 403:
      return fail(new PermissionError(NAME, method), problem)
    case 404:
      return fail(new ResourceNotFoundError(NAME, 'resource'), problem)
    case 429:
      return fail(new AdapterRateLimitError(NAME, parseRetryAfter(headers.get('Retry-After'))), problem)
    default:
      return fail(used ? new AdapterError('', NAME, 'already_answered') : new ValidationError(NAME, ''), problem)
  }
}
