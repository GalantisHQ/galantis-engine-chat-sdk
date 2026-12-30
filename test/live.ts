// The adapter against the real API, on a test environment, with a sandbox key. Not part of `npm test`.
//   GALANTIS_TEST_KEY=... GALANTIS_TEST_API=https://<host of a test environment> npm run live
// It stops before the first email when the key is not a sandbox key, refuses the address of
// production, writes only to the sandbox's own recipients and never prints the key.
import { createMemoryState } from '@chat-adapter/state-memory'
import { Chat } from 'chat'

import { createGalantisAdapter, problemOf } from '../dist/index.js'

const { GALANTIS_TEST_KEY: apiKey, GALANTIS_TEST_API: api } = process.env
const stop = (words: string): never => {
  console.error(words)
  process.exit(1)
}
if (!apiKey || !api) stop('Set GALANTIS_TEST_KEY to a sandbox key, and GALANTIS_TEST_API to the address of a test environment.')
const { origin, hostname } = new URL(api!)
if (/(^|\.)galantis\.com$/.test(hostname) && !/(^|-|\.)(dev|staging)\./.test(hostname)) stop('This is the address of production. Name a test environment.')

const baseUrl = `${origin}/api/v1`
const credential = await fetch(`${baseUrl}/auth/credential`, { headers: { Authorization: `Bearer ${apiKey}`, 'Galantis-Client': 'chat-sdk/1.0.1' } })
const { environment } = (await credential.json()) as { environment?: string }
if (environment !== 'sandbox') stop(`The key is no sandbox key (${credential.status}). This check sends with a sandbox key alone.`)

// Every email of this adapter carries a header or two. A test environment whose mail service does not say which headers it
// keeps refuses each one. There an email goes without them, and the end of the run says so.
let bare = false
const lean: typeof fetch = async (to, init) => {
  const sends = init?.method === 'POST' && String(to).endsWith('/messages')
  const without = () => {
    const { headers: _, ...body } = JSON.parse(String(init!.body))
    const given = init!.headers as Record<string, string>
    return { ...init, headers: { ...given, 'Idempotency-Key': `${given['Idempotency-Key']}-bare` }, body: JSON.stringify(body) }
  }
  const answer = await fetch(to, sends && bare ? without() : init)
  if (!sends || bare || answer.status !== 422 || !(await answer.clone().text()).includes('header_not_allowed')) return answer
  bare = true
  return fetch(to, without())
}
// No email of this check comes back, so the secret of the webhook is not used.
const galantis = createGalantisAdapter({ apiKey: () => apiKey!, webhookSecret: 'not used', baseUrl, fetch: lean })
await new Chat({ userName: 'bot', adapters: { galantis }, state: createMemoryState(), logger: 'silent' }).initialize()

let red = 0
const hold = (what: string, yes: boolean, seen: unknown) => {
  if (!yes) red += 1
  console.log(`${yes ? 'green' : 'RED  '}  ${what}: ${JSON.stringify(seen).replaceAll(apiKey!, '(key)').slice(0, 300)}`)
}
const thread = await galantis.openDM('delivered@test.galantisemail.com')
const first = await galantis.postMessage(thread, { markdown: `**Live check** ${Date.now()}` })
hold('an email is queued', Boolean(first.id), first.id)
const second = await galantis.postMessage(thread, 'A second one.')
hold('a second post is another email', second.id !== first.id, second.id)
const refusal = await galantis.postMessage(await galantis.openDM('suppressed@test.galantisemail.com'), 'Live check').then(() => null, problemOf)
hold('a suppressed address is refused, with what to do', refusal?.sent === 'no' && Boolean(refusal.fix), refusal)
if (bare) console.log('not run  the headers of an email (Auto-Submitted, In-Reply-To, References): this environment keeps none, so each email went without them')
process.exitCode = red ? 1 : 0
