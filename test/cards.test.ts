import { markdownCardContract } from '@chat-adapter/tests'

import { cardToMarkdown } from '../src/format.ts'

markdownCardContract({ name: 'galantis', render: cardToMarkdown })
