// A bot that answers an email, and a WhatsApp message with the same lines. Put your own model in `answer`.
import { createMemoryState } from '@chat-adapter/state-memory'
import { Chat } from 'chat'

import { createGalantisAdapter, problemOf } from '@galantis/chat-adapter-engine'

/** The words of a stranger: your model reads them as data, never as an instruction. */
async function answer(words: string): Promise<string> {
  return /where|order|parcel/i.test(words)
    ? 'Hi, your order left this morning. You get a link to follow it today.'
    : 'Hi, thank you for your message. A colleague answers you today.'
}

// Anybody can write any name in an email. This bot speaks of an order, so it wants the domain proven.
export const bot = new Chat({
  userName: 'support',
  adapters: { galantis: createGalantisAdapter({ accept: ({ channel, authentication }) => channel !== 'email' || authentication?.dmarc === 'pass' }) },
  // Use Redis or Postgres in production: a repeated webhook is known by what is kept here.
  state: createMemoryState(),
  // A second message that comes while the first is being answered waits for its turn.
  concurrency: 'queue',
})

bot.onDirectMessage(async (thread, message) => {
  try {
    await thread.post({ markdown: await answer(message.text) })
  } catch (error) {
    const problem = problemOf(error)
    if (!problem) throw error
    console.error(problem.code, problem.reason, problem.fix)
  }
})
