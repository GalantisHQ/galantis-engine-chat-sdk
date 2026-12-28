// The contracts of `@chat-adapter/tests`, the test package of Chat SDK itself.
import {
  connectWebhookContract, createMockChatInstance, createMockState, inboundMarkdownContract, markdownConverterContract,
  selfMessageContract, threadIdContract,
} from '@chat-adapter/tests'
import { DEFAULT_MAX_INCOMING_PARSE_LENGTH } from 'chat'

import { createGalantisAdapter, GalantisFormatConverter } from '../src/index.ts'
import type { GalantisThreadId } from '../src/index.ts'
import { api, emailCame, KEY, mail, SECRET } from './world.ts'

const world = () => api({ showReceivedMessage: ({ id }) => mail(id === 'own' ? { from: { address: 'help@news.example.com', name: null } } : {}) })
const setup = async () => {
  const adapter = createGalantisAdapter({ apiKey: KEY, webhookSecret: SECRET, from: 'Shop <help@news.example.com>', fetch: world().fetch })
  const chat = createMockChatInstance({ state: createMockState() })
  await adapter.initialize(chat)
  return { adapter, chat }
}
const adapter = createGalantisAdapter({ apiKey: KEY, webhookSecret: SECRET })

threadIdContract<GalantisThreadId>({
  name: 'galantis',
  encode: (id) => adapter.encodeThreadId(id),
  decode: (id) => adapter.decodeThreadId(id),
  cases: [
    { decoded: { channel: 'email', address: 'ada@example.com', root: '<a:b+c/d@example.com>' } },
    { decoded: { channel: 'email', address: 'zoë@example.com', root: '<1@example.com>' } },
    { decoded: { channel: 'whatsapp', address: '+31612345678' }, encoded: 'galantis:whatsapp:KzMxNjEyMzQ1Njc4' },
  ],
})
selfMessageContract({ name: 'galantis', setup, makeOtherMessageRequest: () => emailCame(), makeSelfMessageRequest: () => emailCame('own') })
connectWebhookContract({
  name: 'galantis',
  createAdapter: ({ webhookVerifier }) => createGalantisAdapter({ apiKey: KEY, webhookVerifier, fetch: world().fetch }),
  createAdapterWithSecretAndVerifier: ({ webhookVerifier }) =>
    createGalantisAdapter({ apiKey: KEY, webhookSecret: 'another', webhookVerifier, fetch: world().fetch }),
  makeWebhookRequest: () => emailCame(),
})
markdownConverterContract({ name: 'galantis', converter: new GalantisFormatConverter() })
inboundMarkdownContract({
  name: 'galantis',
  converter: GalantisFormatConverter.prototype,
  maxLength: DEFAULT_MAX_INCOMING_PARSE_LENGTH,
  receive: (text: string) => adapter.parseMessage({
    channel: 'email', id: '1', threadId: adapter.encodeThreadId({ channel: 'email', address: 'ada@example.com', root: '<1@example.com>' }),
    direction: 'in', from: { address: 'ada@example.com', name: null }, to: null, subject: null, text, at: '2026-12-24T09:10:00Z',
    authentication: null, headers: [], files: [],
  }),
})
