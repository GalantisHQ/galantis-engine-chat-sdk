import { extractCard } from '@chat-adapter/shared'
import { BaseFormatConverter, cardChildToFallbackText, parseMarkdown, stringifyMarkdown } from 'chat'
import type { AdapterPostableMessage, CardElement, Root } from 'chat'
import { toHtml } from 'hast-util-to-html'
import { toHast } from 'mdast-util-to-hast'

/** Chat SDK works with Markdown. What a channel shows is made of it in `forEmail` and `forWhatsApp`. */
export class GalantisFormatConverter extends BaseFormatConverter {
  toAst(platformText: string): Root {
    return parseMarkdown(platformText)
  }
  fromAst(ast: Root): string {
    return stringifyMarkdown(ast).trim()
  }
}

type Node = { type: string; value?: string; url?: string; alt?: string; ordered?: boolean; start?: number; checked?: boolean | null; children?: Node[] }
type Marks = Record<'strong' | 'emphasis' | 'delete' | 'inlineCode' | 'code', string>

const WHATSAPP: Marks = { strong: '*', emphasis: '_', delete: '~', inlineCode: '`', code: '```' }
const PLAIN: Marks = { strong: '', emphasis: '', delete: '', inlineCode: '', code: '' }

/** The words of a message for a channel without HTML. `marks` are the signs it has for bold and the like. */
function render(node: Node, marks: Marks): string {
  const within = (between = '') => (node.children ?? []).map((child) => render(child, marks)).join(between)
  const marked = (mark: string, words: string) => (words.trim() === '' ? words : `${mark}${words}${mark}`)
  switch (node.type) {
    case 'root':
    case 'blockquote':
      return within('\n\n')
    case 'strong':
    case 'emphasis':
    case 'delete':
      return marked(marks[node.type], within())
    case 'heading':
      return marked(marks.strong, within())
    case 'inlineCode':
      return marked(marks.inlineCode, node.value ?? '')
    case 'code':
      return marks.code ? `${marks.code}\n${node.value}\n${marks.code}` : (node.value ?? '')
    case 'break':
      return '\n'
    case 'thematicBreak':
      return '---'
    case 'link': {
      const words = within()
      return words === '' || words === node.url || `mailto:${words}` === node.url ? words || (node.url ?? '') : `${words}: ${node.url}`
    }
    case 'image':
      return [node.alt, node.url].filter(Boolean).join(': ')
    case 'list':
      return (node.children ?? [])
        .map((item, at) => {
          const sign = node.ordered ? `${(node.start ?? 1) + at}.` : '-'
          const words = (item.children ?? []).map((child) => render(child, marks)).join('\n')
          return `${sign} ${words.replaceAll('\n', `\n${' '.repeat(sign.length + 1)}`)}`
        })
        .join('\n')
    case 'table':
      return within('\n')
    case 'tableRow':
      return within(' | ')
    default:
      return node.value ?? within()
  }
}

/** Plain words stay as they are. A card becomes its words, and each button with an address a link. */
function read(message: AdapterPostableMessage): { plain: string } | { ast: Root } {
  if (typeof message === 'string') return { plain: message }
  const card = extractCard(message)
  if (card) return { ast: parseMarkdown(cardToMarkdown(card)) }
  if ('raw' in message) return { plain: message.raw }
  if ('markdown' in message) return { ast: parseMarkdown(message.markdown) }
  if ('ast' in message) return { ast: message.ast }
  return { plain: '' }
}

/** A card in Markdown. A button that needs a click in a chat is shown as its words: neither channel has one. */
export function cardToMarkdown(card: CardElement): string {
  const child = (node: any): string | null => {
    const all = (between: string) => (node.children ?? []).map(child).filter(Boolean).join(between)
    switch (node.type) {
      case 'text':
        return node.style === 'bold' ? `**${node.content}**` : node.style === 'muted' ? `_${node.content}_` : node.content
      case 'image':
        return `![${node.alt ?? ''}](${node.url})`
      case 'divider':
        return '---'
      case 'link':
      case 'link-button':
        return `[${node.label}](${node.url})`
      case 'button':
        return `**[${node.label}]**`
      case 'field':
        return `**${node.label}:** ${node.value}`
      case 'actions':
        return all(' ')
      case 'fields':
        return all('\n')
      case 'section':
        return all('\n\n')
      default:
        return cardChildToFallbackText(node)
    }
  }
  const head = [card.title && `**${card.title}**`, card.subtitle].filter(Boolean).join('\n')
  const image = card.imageUrl ? `![](${card.imageUrl})` : ''
  return [head, image, ...card.children.map(child)].filter(Boolean).join('\n\n')
}

export function forEmail(message: AdapterPostableMessage): { text: string; html?: string } {
  const words = read(message)
  if ('plain' in words) return { text: words.plain }
  // Without `allowDangerousHtml`, HTML in the Markdown of a model is dropped.
  return { text: render(words.ast as Node, PLAIN), html: toHtml(toHast(words.ast)) }
}

/** WhatsApp takes 4,096 characters. Longer words are cut at the end of a paragraph, a line or a word. */
export function forWhatsApp(message: AdapterPostableMessage, most = 4096): string[] {
  const words = read(message)
  let rest = ('plain' in words ? words.plain : render(words.ast as Node, WHATSAPP)).trim()
  const parts: string[] = []
  while (rest.length > most) {
    const piece = rest.slice(0, most)
    const end = [piece.lastIndexOf('\n\n'), piece.lastIndexOf('\n'), piece.lastIndexOf(' ')].find((at) => at > most / 2)
    // Not between the two halves of an emoji.
    const at = end ?? (/[\uD800-\uDBFF]$/.test(piece) ? most - 1 : most)
    parts.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at).trimStart()
  }
  return [...parts, rest].filter((part) => part !== '')
}
