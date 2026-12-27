import type { Turn, TurnItem } from './types'

/**
 * What the agent wrote in a turn, as the user reads it: its own text pieces in order, joined by a
 * blank line, without steps, thinking, questions or subagents' text. Empty when it wrote nothing.
 */
export function replyText(items: readonly TurnItem[]): string {
  return items
    .flatMap((item) => (item.kind === 'text' && !item.subagent ? [item.text.trim()] : []))
    .filter(Boolean)
    .join('\n\n')
}

/** Where a turn is quoted: what the user asked, or how a reply the agent began by itself starts. */
export function turnName(turn: Pick<Turn, 'prompt' | 'items'>): string {
  return turn.prompt || replyText(turn.items).slice(0, 200)
}
