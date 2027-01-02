[![Galantis Engine for Chat SDK](https://raw.githubusercontent.com/GalantisHQ/galantis-engine-chat-sdk/main/.github/cover.png)](https://www.galantis.com/engine)

# Galantis Engine for Chat SDK

[![npm version](https://img.shields.io/npm/v/@galantis/chat-adapter-engine?label=npm&color=143cff)](https://www.npmjs.com/package/@galantis/chat-adapter-engine) [![License: MIT](https://img.shields.io/badge/license-MIT-143cff)](LICENSE)

[Documentation](https://www.galantis.com/engine/docs) · [Get an API key](https://console.engine.galantis.com/sign-up)

The [Chat SDK](https://chat-sdk.dev/docs) adapter of [Galantis Engine](https://www.galantis.com/engine): your bot answers on WhatsApp and writes email, with one package and one key.

Receiving email opens soon. What this page says about email that comes in holds from then on.

## Installation

```sh
npm install @galantis/chat-adapter-engine chat @chat-adapter/state-memory
```

## Usage

```ts
import { Chat } from 'chat'
import { createMemoryState } from '@chat-adapter/state-memory'
import { createGalantisAdapter } from '@galantis/chat-adapter-engine'

export const bot = new Chat({
  userName: 'support',
  adapters: { galantis: createGalantisAdapter() },
  state: createMemoryState(),
  concurrency: 'queue',
})

bot.onDirectMessage(async (thread, message) => {
  await thread.post(`You wrote: ${message.text}`)
})
```

Give your webhook to the bot. In Next.js that is `app/api/webhooks/galantis/route.ts`:

```ts
import { after } from 'next/server'
import { bot } from '@/lib/bot'

export const POST = (request: Request) =>
  bot.webhooks.galantis(request, { waitUntil: (task) => after(() => task) })
```

## Test it on your own machine

```bash
npx mocksend run --webhook http://localhost:3000/api/webhooks/galantis -- npm run dev
```

In another terminal, write to your bot as a customer:

```bash
npx mocksend write +32470000000 "Where is my order?"
```

Your bot answers in [Mocksend by Galantis Engine](https://github.com/GalantisHQ/galantis-engine-mocksend), and nobody gets it. It needs no key and no secret: the command gives your bot both. You read the chat at http://127.0.0.1:4800.

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `GALANTIS_API_KEY` | Yes, unless `apiKey` is passed | Your API key |
| `GALANTIS_WEBHOOK_SECRET` | Yes, unless `webhookSecret` or `webhookVerifier` is passed | The secret of your webhook endpoint |
| `GALANTIS_FROM` | No | Who your emails are from, such as `Your Shop <help@news.yourshop.com>` |

## Configuration

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `string` or a function | `GALANTIS_API_KEY` | Your API key |
| `webhookSecret` | `string` or a function | `GALANTIS_WEBHOOK_SECRET` | The secret of your webhook endpoint |
| `webhookVerifier` | `function` | none | Checks a webhook in place of the secret |
| `from` | `string` | `GALANTIS_FROM`, else your default sender | Who your emails are from |
| `replyTo` | `string` | The address the person wrote to | Where answers to your emails go |
| `accept` | `function` | Takes all | Which messages your bot may read |
| `userName` | `string` | `"bot"` | The name of your bot |
| `baseUrl`, `fetch` | `string`, `function` | The API, the `fetch` of the runtime | For a test |

A function is asked again for each call, so a key can be short-lived:

```ts
createGalantisAdapter({ apiKey: async () => vault.read('galantis') })
```

## Platform setup

1. Make an API key with full access in the console of [Galantis Engine](https://www.galantis.com/engine). A key that can only send can't read who wrote. Make it for this bot alone: with the key of an AI app, each answer waits until an owner or admin of your project says yes.
2. Make a webhook endpoint for the event `message.received`, with the address of your route. Its secret is `GALANTIS_WEBHOOK_SECRET`.
3. In production, use a state adapter that lasts, such as Redis. The adapter keeps there which messages it had, and what an answer needs to stay in its thread.

## Features

| | Email | WhatsApp |
| --- | --- | --- |
| Markdown | HTML, with plain text beside it | Bold, italic, strikethrough and code of WhatsApp |
| Cards | Their words, and buttons with an address as links | Their words, and buttons with an address as links |
| Other buttons | Shown as bold words, nobody can press them | Shown as bold words, nobody can press them |
| Menus, modals | No | No |
| Streaming | Sent as one message at the end | Sent as one message at the end |
| Files you send | Yes | No, an error says so |
| Files you receive | Opens soon: `attachment.fetchData()` | No |
| Long answers | One email | Cut into messages of at most 4,096 characters |
| Edit, delete, reactions | No: `NotImplementedError` | No: `NotImplementedError` |
| Typing indicator | Does nothing | Does nothing |
| `fetchMessages` | Empty. Chat SDK keeps the thread in your state | Empty. Chat SDK keeps the thread in your state |

A received reaction doesn't reach your bot.

## One thread, one person

- **Email**: an answer has the headers `In-Reply-To` and `References`, so mail programs keep it in the same conversation. Your bot gets the new words alone, without the old email under them.
- **WhatsApp**: a thread is a phone number.
- **Write first**: `const threadId = await galantis.openDM('ada@example.com')`, or a number such as `+31612345678`, and then `await galantis.postMessage(threadId, 'Your order is packed.')`. Here `galantis` is what `createGalantisAdapter()` gave. To get the answers to such an email, set `replyTo` to an address on your receiving host.

If somebody else answers an email of the thread, he gets a thread of his own. He never gets an answer that was meant for the first person.

## What your bot doesn't get

An email a program wrote (`Auto-Submitted`), one marked as spam or for a virus, one that fails DMARC, and one that unsubscribes. No answer goes out, so two bots never keep writing to each other.

An email without DMARC does come in. To take only senders whose domain is proven:

```ts
createGalantisAdapter({
  accept: ({ channel, authentication }) => channel !== 'email' || authentication?.dmarc === 'pass',
})
```

Received words are the words of a stranger. Give them to a model as data, and let your own code decide about money, addresses and passwords.

## One message, one answer

A webhook can come again. The adapter knows a message by its own ID for 90 days, and gives your bot each message once. Each post also has an idempotency key, made of the received message and the number of the post. If your state is lost, the same message still gives no second answer for 24 hours.

When no clear answer comes from the API, the adapter makes the same call again with the same key, twice at most.

## When a message isn't sent

`thread.post` throws. `problemOf` gives the reason and what to do, in the words of Galantis Engine:

```ts
import { problemOf } from '@galantis/chat-adapter-engine'

try {
  await thread.post(answer)
} catch (error) {
  const problem = problemOf(error)
  if (!problem) throw error
  console.error(problem.code, problem.reason, problem.fix)
}
```

| `code` | What it means |
| --- | --- |
| `whatsapp_window_closed` | This person wrote more than 24 hours ago. WhatsApp then takes an approved template alone, which this adapter doesn't send |
| `already_answered` | This message had an answer before, with other words. Nothing was sent now |
| `no_answer` | It isn't known whether the message was sent (`sent` is `unknown`). Post the same words again: they go out once at most |

After a refusal you can cure the cause and replay the event, ten minutes later or more: Chat SDK leaves out a message it saw in the last ten minutes.

Any other code is the one of the API. The errors are the classes of Chat SDK, such as `AuthenticationError` and `AdapterRateLimitError` with its `retryAfter`.

## Where it runs

On Node.js 22.12 and later. The adapter checks a webhook with Web Crypto. Files need `Buffer`, and Chat SDK imports `async_hooks` and `crypto` of Node.js, so a runtime without them can't run it.

## Work on it

`npm test` runs the contracts of `@chat-adapter/tests` and our own tests, against a stand-in that holds each call to the description of the API. `npm run example` starts the bot of `examples/`. `npm run live` sends to the sandbox's own addresses, with a sandbox key.

## Documentation and help

- [Documentation](https://www.galantis.com/engine/docs) and [every error with its fix](https://www.galantis.com/engine/messaging/errors)
- For AI assistants and coding agents: [llms.txt](https://www.galantis.com/engine/llms.txt). Every page of the documentation is also there as Markdown: add `.md` to its address
- Questions: support@galantis.com, or [an issue on GitHub](https://github.com/GalantisHQ/galantis-engine-chat-sdk/issues)

## License

[MIT](LICENSE). Galantis is a trade name of DigiFist BV, Antwerp, Belgium. Chat SDK is made by Vercel. This package is made by Galantis.
