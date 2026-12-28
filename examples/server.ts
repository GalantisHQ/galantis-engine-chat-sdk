// GALANTIS_API_KEY=... GALANTIS_WEBHOOK_SECRET=... npm run example
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'

import { bot } from './bot.ts'

createServer(async (request, response) => {
  const answer = await bot.webhooks.galantis(
    new Request('http://localhost/webhooks/galantis', {
      method: 'POST',
      headers: request.headers as Record<string, string>,
      body: await buffer(request),
    }),
  )
  response.writeHead(answer.status).end(await answer.text())
}).listen(3000, () => console.log('Your webhook is http://localhost:3000/webhooks/galantis'))
