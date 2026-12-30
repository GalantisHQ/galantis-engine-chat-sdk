import { expect, test, vi } from 'vitest'

import { api, emailCame, KEY, mail, queued, SECRET } from './world.ts'

vi.mock('@galantis/chat-adapter-engine', () => import('../src/index.ts'))

test('the example answers an email', async () => {
  const engine = api({ showReceivedMessage: () => mail({ content: { reply_text: 'Where is my parcel?' } }), sendMessage: () => queued() })
  vi.stubEnv('GALANTIS_API_KEY', KEY)
  vi.stubEnv('GALANTIS_WEBHOOK_SECRET', SECRET)
  vi.stubGlobal('fetch', engine.fetch)
  const { bot } = await import('../examples/bot.ts')
  const tasks: Promise<unknown>[] = []
  await bot.webhooks.galantis(emailCame(), { waitUntil: (task) => void tasks.push(task) })
  await Promise.all(tasks)
  expect(engine.faults).toEqual([])
  expect(engine.sends()[0]!.body).toMatchObject({ to: 'ada@example.com', subject: 'Re: My order 1001', text: expect.stringContaining('left this morning') })
})
