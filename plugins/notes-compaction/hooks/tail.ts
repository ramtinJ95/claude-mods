import type { SessionMessage } from 'claude-code'
import { windowMarker } from './windows.ts'

/** What a window opened by /compact or idle rollover carries of the conversation since the last notes save. */
export type TailMode = 'off' | 'conversation' | 'full'
export const TAIL_MODES: readonly TailMode[] = ['off', 'conversation', 'full']

type ToolUse = SessionMessage['toolUses'][number]

/**
 * Where the current window's unsaved conversation starts in `messages`: right after the message that made its
 * last successful notes save. `undefined` when the window, as far as it is in view, holds no such save.
 */
export function savedCut(messages: readonly SessionMessage[], isSave: (use: ToolUse) => boolean): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    const marker = windowMarker(message)
    if (marker && !marker.repeated) return
    if (message.role === 'assistant' && message.toolUses.some(isSave)) return i + 1
  }
}

const built = (message: SessionMessage): SessionMessage => ({ role: message.role, text: message.text, toolUses: [] })

/**
 * The messages a new window carries: what followed the last notes save, or, when Claude Code compacted the window
 * since, what follows the marker it put back. `conversation` keeps what was said: user messages as they are,
 * and assistant text without its tool calls, consecutive replies joined. `full` keeps messages whole, reducing to
 * its text any whose tool calls and results are not both carried, since a call without its result is not valid.
 * A message kept whole keeps the engine's handle, and with it attachments and thinking.
 */
export function tailOf(messages: readonly SessionMessage[], mode: TailMode, isSave: (use: ToolUse) => boolean): SessionMessage[] {
  if (mode === 'off') return []
  // Past a marker Claude Code's compaction put back, its summary stands for what came before.
  const cut = Math.max(savedCut(messages, isSave) ?? 0, messages.findLastIndex((message) => windowMarker(message)) + 1)
  const tail = messages.slice(cut)
  if (mode === 'conversation') {
    const said: SessionMessage[] = []
    for (const message of tail) {
      if (!message.text.trim()) continue
      const whole = message.role === 'user' && !message.toolResults?.length
      const last = said.at(-1)
      if (message.role === 'assistant' && last?.role === 'assistant')
        said[said.length - 1] = { ...built(last), text: `${last.text}\n\n${message.text}` }
      else said.push(whole ? message : built(message))
    }
    return said
  }
  let kept = tail
  for (;;) {
    const calls = new Set(kept.flatMap((message) => message.toolUses.map((use) => use.tool_use_id)))
    const results = new Set(kept.flatMap((message) => (message.toolResults ?? []).map((result) => result.tool_use_id)))
    const paired = kept.flatMap((message) => {
      const orphaned =
        message.toolUses.some((use) => !results.has(use.tool_use_id)) ||
        (message.toolResults ?? []).some((result) => !calls.has(result.tool_use_id))
      if (!orphaned) return [message]
      return message.text.trim() ? [built(message)] : []
    })
    if (paired.length === kept.length && paired.every((message, i) => message === kept[i])) return paired
    kept = paired
  }
}
