import type {
  EngineInterface,
  Register,
  RenderElement,
  SessionCompacted,
  SessionMessage,
  Timer,
  ToolCallInput,
  ToolCallResult,
} from 'claude-code'
import { MESSAGE_LIMIT, useHistory } from './history.ts'
import {
  agentIdOf,
  agentName,
  integer,
  MUTATIONS,
  type Note,
  noteFileName,
  notesPrefix,
  ROOT,
  recentPaths,
  resolvePath,
  useNotes,
  WRITE_ACTIONS,
} from './notes.ts'
import { savedCut, TAIL_MODES, type TailMode, tailOf } from './tail.ts'
import {
  afterCompaction,
  GUIDANCE,
  newState,
  nextWindow,
  OPENING_PROMPTS,
  type Opening,
  REMINDER_POINTS,
  reminderFor,
  remindersDone,
  type SessionState,
  TASK_BOUNDARY_PRESETS,
  taskBoundaryFor,
  tokenLabel,
  type WindowIdentity,
  windowMarker,
  windowText,
} from './windows.ts'

const NOTES_TOOL = 'mcp__notes-compaction__notes'
const NEW_CONTEXT_TOOL = 'mcp__notes-compaction__new_context'

type Namespace = 'notes' | 'history'
interface ActionSpec {
  fields: readonly string[]
  required?: readonly string[]
}
/** Each tool's actions: the fields they take and which are required. Help, filtering and checks derive from it. */
const ACTIONS: Record<Namespace, Record<string, ActionSpec>> = {
  notes: {
    list: { fields: ['path', 'file_order', 'file_order_by', 'limit'] },
    read: { fields: ['path', 'start_line', 'stop_line'], required: ['path'] },
    search: { fields: ['query', 'path', 'limit', 'max_matches_per_file', 'recent_file_first'], required: ['query'] },
    append: { fields: ['path', 'text'], required: ['path', 'text'] },
    write: { fields: ['path', 'text'], required: ['path', 'text'] },
    delete: { fields: ['path'], required: ['path'] },
  },
  history: {
    list_windows: { fields: ['agent_name', 'limit', 'recent_first'] },
    list: {
      fields: ['agent_name', 'window_id', 'role', 'tool_name', 'limit', 'max_chars_per_item', 'recent_first'],
    },
    read: {
      fields: ['agent_name', 'window_id', 'item_id', 'offset_chars', 'limit_chars'],
      required: ['item_id'],
    },
    search: {
      fields: ['agent_name', 'window_id', 'role', 'tool_name', 'query', 'limit', 'recent_first'],
      required: ['query'],
    },
  },
}
/**
 * Names from before 0.3.0, still accepted: Claude Code hands a call to the hook without checking it against the
 * schema, and sessions in flight and copied transcripts carry these. `content` is what Pi's notes call `text`, and
 * what a model that knows them sends. Schemas and help show only the current names.
 */
const EARLIER: Record<Namespace, { actions: Record<string, string>; fields: Record<string, string> }> = {
  notes: {
    actions: {
      list_files_by_prefix: 'list',
      read_file: 'read',
      search_contents: 'search',
      append_to_file: 'append',
      write_file: 'write',
    },
    fields: { prefix: 'path', path_prefix: 'path', max_results: 'limit', max_files: 'limit', content: 'text' },
  },
  history: { actions: { list_items: 'list', read_item: 'read', search_contents: 'search' }, fields: {} },
}
const currentAction = (namespace: Namespace, action: unknown) =>
  typeof action === 'string' ? (EARLIER[namespace].actions[action] ?? action) : action
/** A notes save that succeeded, as the transcript shows the call. */
const isSave = (use: SessionMessage['toolUses'][number]) =>
  use.tool === NOTES_TOOL && !use.isError && WRITE_ACTIONS.includes(currentAction('notes', use.input['action']))
const actionNames = (namespace: Namespace) => ['help', ...Object.keys(ACTIONS[namespace])]
const STRING = { type: 'string' }
const POSITIVE = { type: 'integer', minimum: 1 }
const NOTES_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: actionNames('notes') },
    path: { type: 'string', description: 'File for read, write, append and delete; prefix for list and search' },
    text: STRING,
    query: STRING,
    start_line: POSITIVE,
    stop_line: POSITIVE,
    limit: POSITIVE,
    max_matches_per_file: POSITIVE,
    file_order: { type: 'string', enum: ['ascending', 'descending'] },
    file_order_by: { type: 'string', enum: ['name', 'created_at', 'updated_at'] },
    recent_file_first: { type: 'boolean' },
  },
  additionalProperties: false,
}
const HISTORY_SCHEMA = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: actionNames('history') },
    agent_name: STRING,
    item_id: STRING,
    window_id: STRING,
    query: STRING,
    limit: POSITIVE,
    limit_chars: POSITIVE,
    max_chars_per_item: POSITIVE,
    offset_chars: { type: 'integer', minimum: 0 },
    recent_first: { type: 'boolean' },
    role: { type: 'string', enum: ['user', 'assistant', 'tool'] },
    tool_name: STRING,
  },
  additionalProperties: false,
}
const EMPTY_SCHEMA = { type: 'object', properties: {}, additionalProperties: false }
/** new_context takes `resume` only while the /notes setting allows a window that waits for the user. */
const WAITING_SCHEMA = {
  type: 'object',
  properties: {
    resume: {
      type: 'boolean',
      description:
        "False: the user's whole request is done; finish your reply, and the fresh window waits for them. True (default): continue at once",
    },
  },
  additionalProperties: false,
}
const newContextTool = (waits: boolean) => ({
  name: 'new_context',
  description: 'Start fresh from saved notes; recover earlier conversation through history',
  inputSchema: waits ? WAITING_SCHEMA : EMPTY_SCHEMA,
  isDeferred: false,
})
const TOOLS = [
  {
    name: 'notes',
    // The description carries the checkpoint guidance: prompt events do not reach this mod (see AGENTS.md).
    description: `Persistent notes. write replaces; append adds; delete removes. Virtual paths: relative uses current agent; cross-agent uses <agent>/notes[/path], read-only. list and search without a path cover every agent. Call with no arguments for help.\n\n${GUIDANCE}`,
    inputSchema: NOTES_SCHEMA,
    isDeferred: false,
  },
  {
    name: 'history',
    description: "Search earlier conversation, don't browse it. Pass returned IDs unchanged. Call with no arguments for help.",
    inputSchema: HISTORY_SCHEMA,
    isDeferred: true,
  },
  { name: 'get_context_remaining', description: 'Remaining context tokens', inputSchema: EMPTY_SCHEMA, isDeferred: true },
]

const SCHEMAS = { notes: NOTES_SCHEMA, history: HISTORY_SCHEMA }

/**
 * The tool's own arguments under their current names: tool.call's input also carries reserved keys beside them.
 * An earlier name fills in only where its current one is absent. For history, a query alone means search.
 */
function args(e: object, namespace: Namespace): Record<string, unknown> {
  const keys = Object.keys(SCHEMAS[namespace].properties)
  const params = Object.fromEntries(Object.entries(e).filter(([key]) => keys.includes(key)))
  for (const [earlier, name] of Object.entries(EARLIER[namespace].fields)) {
    const value = (e as Record<string, unknown>)[earlier]
    if (value !== undefined && params[name] === undefined) params[name] = value
  }
  if ('action' in params) params['action'] = currentAction(namespace, params['action'])
  else if (namespace === 'history' && typeof params['query'] === 'string') params['action'] = 'search'
  return params
}

/** Help-backed tools: no arguments, or action help, lists each action's fields; optional ones end in `?`. */
function discovery(namespace: Namespace, params: Record<string, unknown>) {
  const keys = Object.keys(params)
  if (keys.length && params['action'] !== 'help') return
  if (keys.some((key) => key !== 'action')) throw new Error('Help accepts only action: help')
  return {
    actions: Object.fromEntries([
      ['help', ''],
      ...Object.entries(ACTIONS[namespace]).map(([action, spec]) => [
        action,
        spec.fields.map((field) => (spec.required?.includes(field) ? field : `${field}?`)).join(' '),
      ]),
    ]),
  }
}

/** The action's own fields, with its required ones present. */
function relevant(namespace: Namespace, params: Record<string, unknown>) {
  const spec = ACTIONS[namespace][String(params['action'])]
  if (!spec) throw new Error('Unknown action')
  const missing = (spec.required ?? []).filter((field) => typeof params[field] !== 'string' || !params[field])
  if (missing.length)
    throw new Error(
      `${namespace} ${String(params['action'])} requires ${missing.join(' and ')}` +
        (namespace === 'history' && params['action'] === 'read'
          ? '. Copy it from a search or list result'
          : ''),
    )
  const scoped = Object.fromEntries(
    Object.entries(params).filter(([key]) => key === 'action' || spec.fields.includes(key)),
  )
  return { scoped, spec }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const result = (payload: unknown) => ({ result: JSON.stringify(payload) })
const failure = (error: unknown) => ({ deny: message(error) })

/**
 * Where Claude Code keeps plugins out of compaction (2.1.299+ on machines with managed settings and for Team and
 * Enterprise organizations), a rollover is Claude Code's summary told to defer to the notes.
 */
const ROLLOVER_SUMMARY =
  'The agent saved its working state in notes and continues from them in a new context window. Write at most a few lines: the user\'s latest request in their words, and only what happened after the last notes save that the notes lack. Do not restate saved notes.'
const BLOCKED_NOTICE =
  "Claude Code keeps plugins out of compaction here, so each new window starts from a short Claude Code summary and your notes. Compaction at the threshold stays Claude Code's own."

const PENDING = 'A notes checkpoint or rollover is already pending.'
const CHECKPOINT_FIRST = 'Saving a notes checkpoint first. The new window opens after it completes.'
const ROLLOVER_FAILED = 'Context rollover failed. The existing context remains.'
const NOTE_FIRST = 'Save your progress with notes, wait for the write to succeed, then call new_context next.'
const ROLLOVER_WITHDRAWN = 'The requested new window will not open. Save again, then call new_context.'
const WAITING_OFF = 'Rollover without continuation is off here. Continue in this window, or omit resume to continue in a new one.'

const CHECKPOINT_PROMPT =
  '<context_window_reminder>\nContext checkpoint requested. Save the current state with notes, then finish your response. The new window opens after this turn. Do not call new_context. If saving fails, report the failure without rolling over.\n</context_window_reminder>'

/** One successful root write: root's whole note set after it, its window, and the session's subagents. */
interface Revision {
  /** The writing session, so /notes can prune its records with it. */
  session?: string
  notes: Note[]
  window?: WindowIdentity
  agents?: string[]
}
/** $.fs.read takes at most 4 MiB, so a revision must stay below it to be restorable. */
const REVISION_LIMIT = 4_000_000

// Module state restarts on reload; the window identity itself is persisted per session.
let storage: Promise<string> | undefined
let sessionId: string | undefined
let loaded: { dir: string; promise: Promise<{ dir: string; state: SessionState }> } | undefined
/** The main tool calls one model request made, new_context aside: how many started, and whether its notes writes saved or failed. */
interface CallGroup {
  calls: number
  saved: boolean
  failed: boolean
}
const newGroup = (): CallGroup => ({ calls: 0, saved: false, failed: false })
/** A group whose notes writes all succeeded, with at least one. */
const savedIn = (group: CallGroup | undefined) => group !== undefined && group.saved && !group.failed
/**
 * The running main turn. Between turns, Claude Code compacts on its own only while idle. `group` is the current
 * model request's calls, `previous` the latest earlier group that made any, and `written` the latest group that
 * wrote notes: new_context requires a save in the calls just before it, and a turn's notes are fresh when its
 * latest writes saved, so a failed write stops counting once a later group saves.
 */
let turn: { id: string; group: CallGroup; previous?: CallGroup; written?: CallGroup } | undefined
/** The window whose latest completed turn saved fresh notes. */
let freshWindowId: string | undefined
/**
 * At most one rollover at a time: requested by new_context, a checkpoint (/compact or idle compaction), or the
 * /compact opening it. Each carries how its window opens: /compact's waits for the user, as Claude Code's does,
 * and so does one new_context asked for with `resume: false`. `tail`: the window may carry the rollover tail,
 * which new_context's never does.
 */
let pending:
  | { kind: 'requested'; opening: 'continue' | 'wait' }
  | { kind: 'checkpoint'; windowId: string; opening: Opening }
  | { kind: 'rolling'; opening: Opening; tail: boolean; answered: boolean }
  | undefined
/** The context whose idle compaction already asked for a checkpoint; a later one there stays Claude Code's own. */
let idleCheckpointWindowId: string | undefined
/**
 * Where our session.compact hook may be skipped, Claude Code's idle compaction goes unseen, so the idle rollover
 * runs from this timer instead, armed when a main turn completes. Claude Code compacts a conversation of at least
 * its minimum size at 90% of a one-hour prompt cache (54 minutes); the rollover's first request comes before that
 * and restarts its clock.
 */
let idleTimer: Timer | undefined
/** Our session.compact hook answered in this process; the stored `compaction` may predate an upgrade into the block. */
let compactHookRan = false
const IDLE_ROLLOVER_MS = 50 * 60 * 1000
const IDLE_MIN_TOKENS = 200_000
const IDLE_MIN_TOKENS_FLOOR = 100_000
/**
 * Where Claude Code compacts on its own (an auto-compact window such as 400k), refreshed each turn.
 * Reminders and remaining context measure against it, so checkpoints come before that compaction.
 */
let compactThreshold: number | undefined
/** Parallel calls in one batch would otherwise read the same note before either append lands. */
let notesQueue: Promise<unknown> = Promise.resolve()
/** The /notes setting: run Claude Code's summary before each new window, as Pi's normal compaction does. */
let normalCompaction = false
/** The /notes setting: new_context may take `resume: false`, for a window that waits for the user once the task is done. */
let taskCompletionRollover = false
/** The /notes setting: the context size, in tokens, past which the agent is nudged to roll over at its next task boundary; 0 is off. */
let taskBoundaryReminder = 0
/** The /notes setting: at what percent of the limit the two rollover reminders go out. */
let reminderPoints = REMINDER_POINTS[0]!
/**
 * The /notes setting: what a window opened by /compact or idle compaction carries of the conversation since the
 * last notes save. With it on, a window that holds a save rolls over at once, without a checkpoint turn first.
 */
let rolloverTail: TailMode = 'off'
/**
 * Whether our session.compact hook answers (`hooked`) or Claude Code skips it (`blocked`), as the last rollover or
 * compaction found; unknown until then, and treated as possibly blocked. Kept in the store, so where the hook
 * answers, rollover's /compact carries no summary instructions; after an upgrade into the block, the first
 * rollover is therefore Claude Code's full summary.
 */
let compaction: 'hooked' | 'blocked' | undefined
/** What the /notes pane shows; a change redraws it. */
let panel: { status: string[]; confirmPrune: boolean; message?: string } = { status: [], confirmPrune: false }
const PANE = 'notes-compaction'

// The engine follows $ only into functions declared in this file, so all I/O lives here.

/** Storage outside ~/.claude, which may be a synced dotfiles directory. */
function storageRoot($: EngineInterface): Promise<string> {
  storage ??= dataHome($)
  return storage
}

async function dataHome($: EngineInterface): Promise<string> {
  return `${(await $.env.get('XDG_DATA_HOME')) || `${await $.env.get('HOME')}/.local/share`}/claude-notes-compaction`
}

/** Where Claude Code keeps this profile's transcripts, one folder per project. */
async function transcriptsDir($: EngineInterface): Promise<string> {
  return `${(await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`}/projects`
}

async function revisionPath($: EngineInterface, toolUseId: string): Promise<string> {
  return `${await storageRoot($)}/revisions/${toolUseId}.json`
}

const rootNotesDir = (sessionDir: string) => `${sessionDir}/notes`

/**
 * Root notes live with their session. A subagent's live under its agent ID, which is unique,
 * so a fork that carries the Agent call reaches the same notes.
 */
async function notesDir($: EngineInterface, agent: string): Promise<string> {
  const id = agentIdOf(agent)
  return id === undefined ? rootNotesDir((await session($)).dir) : `${await storageRoot($)}/agents/${id}/notes`
}

/** The session's state, loaded once; concurrent first calls share the load, and a failed one is retried. */
async function session($: EngineInterface) {
  sessionId ??= await $.session.id()
  const dir = `${await storageRoot($)}/sessions/${sessionId}`
  if (loaded?.dir !== dir) {
    const promise = loadSession($, dir)
    loaded = { dir, promise }
    promise.catch(() => {
      if (loaded?.promise === promise) loaded = undefined
    })
  }
  return loaded.promise
}

/**
 * A session without state is new, or a fork (`--fork-session`, `/branch`) whose transcript was
 * copied from its parent. Like Pi's receipts, each successful root write saves a revision under its
 * tool use ID, so the last write the copied transcript shows restores the notes as they stood at
 * the fork point. A window marker after that write wins for the window identity.
 */
async function loadSession($: EngineInterface, dir: string) {
  const path = `${dir}/state.json`
  if (await $.fs.exists(path)) return { dir, state: JSON.parse(await $.fs.read(path)) as SessionState }
  const messages = await $.session.messages()
  const markers = messages.map(windowMarker)
  const state = newState()
  state.projects = await transcriptsDir($)
  // A fork inherits the subagents its copied transcript launched, with their notes.
  const launched = messages.flatMap((m) => m.toolUses.flatMap((use) => (use.agentId ? [agentName(use.agentId)] : [])))
  if (launched.length) state.agents = [...new Set(launched)]
  let restored: Revision | undefined
  let restoredFrom: string | undefined
  let markerWindow: WindowIdentity | undefined
  let sawWrite = false
  for (let i = messages.length - 1; i >= 0 && !restored; i--) {
    const marker = markers[i]
    if (marker && !markerWindow)
      markerWindow = {
        firstWindowId: marker.first ?? marker.current,
        currentWindowId: marker.current,
        ...(marker.previous ? { previousWindowId: marker.previous } : {}),
        windowNumber: markers.filter((m) => m && !m.repeated).length,
      }
    for (const use of [...messages[i]!.toolUses].reverse()) {
      if (use.tool !== NOTES_TOOL || use.isError || !MUTATIONS.includes(currentAction('notes', use.input['action'])))
        continue
      sawWrite = true
      const file = await revisionPath($, use.tool_use_id)
      if (!(await $.fs.exists(file))) continue
      restored = JSON.parse(await $.fs.read(file)) as Revision
      restoredFrom = use.tool_use_id
      break
    }
  }
  state.window = markerWindow ?? restored?.window ?? state.window
  if (restored) {
    await Promise.all(restored.notes.map((note) => writeNote($, rootNotesDir(dir), note)))
    state.agents = [...new Set([...(state.agents ?? []), ...(restored.agents ?? [])])]
    state.restoredFrom = restoredFrom
  } else if (sawWrite || messages.length >= MESSAGE_LIMIT)
    $.ui.toast("This session's earlier notes could not be restored. Notes start empty; earlier history remains.")
  // Persist before use: history and notes may cite the first window's ID before anything else is saved.
  await saveState($, dir, state)
  return { dir, state }
}

async function saveState($: EngineInterface, dir: string, state: SessionState) {
  await $.fs.write(`${dir}/state.json`, JSON.stringify(state))
}

async function writeNote($: EngineInterface, dir: string, note: Note) {
  await $.fs.write(`${dir}/${await noteFileName(note.path)}`, JSON.stringify(note))
}

/** $.fs cannot delete. */
async function removeNote($: EngineInterface, dir: string, path: string) {
  const run = await $.process.run(['rm', '-f', '--', `${dir}/${await noteFileName(path)}`])
  if (run.exitCode !== 0) throw new Error(run.stderr.trim() || `rm exited ${run.exitCode}`)
}

/** Every agent's notes under their full virtual paths: what list and search cover when no path narrows them. */
async function allNotes($: EngineInterface, self: string): Promise<Map<string, Note>> {
  const { state } = await session($)
  const merged = new Map<string, Note>()
  for (const agent of new Set([ROOT, self, ...(state.agents ?? [])]))
    for (const note of (await readNotes($, await notesDir($, agent))).values()) {
      const path = notesPrefix(agent) + note.path
      merged.set(path, { ...note, path })
    }
  return merged
}

async function readNotes($: EngineInterface, dir: string): Promise<Map<string, Note>> {
  if (!(await $.fs.exists(dir))) return new Map()
  const files = (await $.fs.list(dir)).filter((entry) => entry.kind === 'file' && entry.name.endsWith('.json'))
  const notes = await Promise.all(files.map(async (entry) => JSON.parse(await $.fs.read(`${dir}/${entry.name}`)) as Note))
  return new Map(notes.map((note) => [note.path, note]))
}

/** One note, for a read: its own file instead of the whole set. */
async function readNote($: EngineInterface, dir: string, path: string): Promise<Map<string, Note>> {
  const file = `${dir}/${await noteFileName(path)}`
  if (!(await $.fs.exists(file))) return new Map()
  const note = JSON.parse(await $.fs.read(file)) as Note
  return new Map([[note.path, note]])
}

/**
 * Whether a note path may name this agent: root, the caller, subagents that wrote notes here, or
 * a subagent the transcript in view launched.
 */
async function isSessionAgent($: EngineInterface, self: string, agent: string): Promise<boolean> {
  if (agent === ROOT || agent === self || (await session($)).state.agents?.includes(agent)) return true
  return (await $.session.messages()).some((m) => m.toolUses.some((use) => use.agentId && agentName(use.agentId) === agent))
}

/**
 * The window's opening message, after `kept` (normal compaction's summary, or nothing for a
 * notes-only window); the conversation continues once it stands, unless it waits for the user.
 * `tail` follows the marker, so its rows belong to the new window and end right before the next prompt.
 */
async function openWindow(
  $: EngineInterface,
  kept: readonly SessionMessage[],
  opening: Opening,
  tail: readonly SessionMessage[] = [],
): Promise<SessionCompacted> {
  const marker = await advanceWindow($, tail.length)
  if (opening !== 'wait') $.clock.after(100, () => $.prompt.submit({ text: OPENING_PROMPTS[opening] }))
  return {
    messages: [
      ...kept,
      { role: 'user', text: marker, toolUses: [] },
      ...(tail.length ? tail : [{ role: 'assistant' as const, text: 'New context window opened.', toolUses: [] }]),
    ],
  }
}

/**
 * Moves the session into its next window, whose reminders start over, and returns that window's marker,
 * which counts the `carried` messages of a rollover tail.
 */
async function advanceWindow($: EngineInterface, carried = 0): Promise<string> {
  const { dir, state } = await session($)
  const ids = nextWindow(state.window)
  const recent = recentPaths(await readNotes($, rootNotesDir(dir)), ROOT)
  state.window = ids
  state.reminded = []
  delete state.unsentMarker
  await saveState($, dir, state)
  return windowText(ROOT, ids, recent, { carried: { count: carried, textOnly: rolloverTail === 'conversation' } })
}

/**
 * Rollover runs between turns through /compact: the one route on which our session.compact hook answers.
 * Where Claude Code skips that hook, its own summary runs instead, guided to defer to the notes.
 */
function roll($: EngineInterface, opening: Opening, tail: boolean) {
  const rolling = { kind: 'rolling' as const, opening, tail, answered: false }
  pending = rolling
  $.clock.after(100, async () => {
    try {
      const guided = !normalCompaction && compaction !== 'hooked'
      await $.command.run({ command: 'compact', ...(guided ? { args: ROLLOVER_SUMMARY } : {}) })
      if (!rolling.answered) await continueAfterSummary($, opening)
    } catch (error) {
      $.ui.toast(`Context rollover failed: ${message(error)}. The existing context remains.`)
    } finally {
      pending = undefined
    }
  })
}

/**
 * The window after Claude Code's own summary, when our hook could not answer: the marker that history reads
 * window boundaries from arrives as the prompt that continues. Usage reads no context until the next request,
 * so a context still measured means no compaction ran.
 */
async function continueAfterSummary($: EngineInterface, opening: Opening) {
  if ((await $.session.usage()).context.tokens !== undefined)
    throw new Error('Claude Code did not compact the conversation')
  if (compaction !== 'blocked') {
    $.ui.toast(BLOCKED_NOTICE)
    await setCompaction($, 'blocked')
  }
  const marker = await advanceWindow($)
  if (opening === 'wait') {
    const { dir, state } = await session($)
    state.unsentMarker = marker
    await saveState($, dir, state)
  } else $.clock.after(100, () => $.prompt.submit({ text: `${marker}\n${OPENING_PROMPTS[opening]}` }))
}

async function setCompaction($: EngineInterface, found: 'hooked' | 'blocked') {
  compaction = found
  await $.store.set('compaction', found)
}

/** In place of a compaction: a turn that saves notes, after which turn.complete rolls into a window opened as `opening`. */
function checkpoint($: EngineInterface, windowId: string, guidance: string, opening: Opening) {
  pending = { kind: 'checkpoint', windowId, opening }
  $.clock.after(100, () => $.prompt.submit({ text: CHECKPOINT_PROMPT + guidance }))
}

function armIdleRollover($: EngineInterface) {
  idleTimer?.cancel()
  idleTimer = undefined
  if (compactHookRan || normalCompaction) return
  idleTimer = $.clock.after(IDLE_ROLLOVER_MS, () => {
    idleTimer = undefined
    idleRollover($).catch((error) => $.ui.toast(`Idle rollover failed: ${message(error)}. The existing context remains.`))
  })
}

/** What the session.compact hook does with Claude Code's idle compaction, for a context it would compact. */
async function idleRollover($: EngineInterface) {
  const idle = () => !turn && !pending && !compactHookRan && !normalCompaction && compactThreshold !== undefined
  if (!idle() || (await $.settings.read({})).idleCompaction === false) return
  const { tokens } = await contextUsed($)
  const configured = Number((await $.env.get('CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS')) || NaN)
  const minTokens = Number.isFinite(configured) ? Math.max(IDLE_MIN_TOKENS_FLOOR, configured) : IDLE_MIN_TOKENS
  if (tokens === undefined || tokens < minTokens) return
  const windowId = (await session($)).state.window.currentWindowId
  const carries = await carriesFromSave($)
  // A turn or /compact may have started while this read.
  if (!idle()) return
  if (freshWindowId === windowId || carries) return roll($, 'resume', true)
  if (idleCheckpointWindowId === windowId) return
  idleCheckpointWindowId = windowId
  checkpoint($, windowId, '', 'resume')
}

/**
 * A rollover now needs no checkpoint turn: a tail is chosen and the window holds a save for it to start from.
 * Where Claude Code keeps plugins out of compaction, no tail can be carried.
 */
async function carriesFromSave($: EngineInterface): Promise<boolean> {
  return rolloverTail !== 'off' && compaction !== 'blocked' && savedCut(await $.session.messages(), isSave) !== undefined
}

async function refreshThreshold($: EngineInterface) {
  const breakdown = (await $.session.usage({ breakdown: 'summary' })).context.breakdown
  compactThreshold = breakdown?.isAutoCompactEnabled ? breakdown.autoCompactThreshold : undefined
}

async function contextUsed($: EngineInterface): Promise<{ limit: number; tokens?: number }> {
  const { context } = await $.session.usage()
  return { limit: Math.min(context.window, compactThreshold ?? context.window), tokens: context.tokens }
}

/**
 * Characters of tool results since the model's last request. Measured usage stops at that request,
 * so a large batch (several file reads) would otherwise cross the limit unseen.
 */
let batchChars = 0
/** A rough, early-leaning conversion for code and prose alike. */
const CHARS_PER_TOKEN = 3
/** The context dueReminder last measured, and the share of the limit it must fall by to count as a compaction. */
let measured: number | undefined
const UNSEEN_COMPACTION_DROP = 0.1

/**
 * The context reminder due once `unsentChars` more reach the model, marked sent. Each fires once per window.
 * The task-boundary one goes out only `afterTools`: it asks for a rollover at the next boundary of agentic work.
 */
async function dueReminder($: EngineInterface, unsentChars: number, afterTools = false): Promise<string | undefined> {
  const { dir, state } = await session($)
  // Where the hook answers, compaction resets reminders there, so a reminded-out window needs no measuring.
  if (compaction === 'hooked' && remindersDone(state)) return
  const { limit, tokens } = await contextUsed($)
  if (compaction !== 'hooked') {
    // Where Claude Code keeps plugins out of compaction, its own compaction goes unseen here. Measured context only
    // grows within a window, so a clear fall since the last check, or none measured (also on resume), means one ran.
    const compacted = tokens === undefined || (measured !== undefined && measured - tokens > limit * UNSEEN_COMPACTION_DROP)
    measured = tokens
    const kept = afterCompaction(state.reminded)
    if (compacted && kept.length < state.reminded.length) {
      state.reminded = kept
      await saveState($, dir, state)
    }
  }
  if (remindersDone(state)) return
  const estimate = tokens === undefined ? undefined : tokens + unsentChars / CHARS_PER_TOKEN
  const reminder =
    reminderFor(state, estimate === undefined || limit <= 0 ? undefined : (100 * estimate) / limit, reminderPoints) ??
    (afterTools && estimate !== undefined
      ? taskBoundaryFor(state, estimate, limit, taskBoundaryReminder, taskCompletionRollover)
      : undefined)
  if (reminder) await saveState($, dir, state)
  return reminder
}

/** Mid-turn, reminders ride on tool results, the one channel to the model. */
async function remind($: EngineInterface, agentId: string | undefined, called: ToolCallResult): Promise<ToolCallResult> {
  if (agentId !== undefined || called.deny !== undefined) return called
  batchChars += (called.text ?? (typeof called.result === 'string' ? called.result : JSON.stringify(called.result ?? ''))).length
  try {
    const reminder = await dueReminder($, batchChars, true)
    return reminder ? { ...called, context: [...(called.context ?? []), reminder] } : called
  } catch {
    return called
  }
}

function callNotes($: EngineInterface, e: ToolCallInput): Promise<ToolCallResult> {
  const run = notesQueue.then(() => runNotes($, e))
  notesQueue = run.catch(() => undefined)
  return run
}

async function runNotes($: EngineInterface, e: ToolCallInput): Promise<ToolCallResult> {
  const params = args(e, 'notes')
  const action = params['action']
  // A delete changes notes without being a save: it neither satisfies new_context nor fails it.
  const isWrite = WRITE_ACTIONS.includes(action)
  const main = e.agentId === undefined
  try {
    const help = discovery('notes', params)
    if (help) return result(help)
    const { scoped, spec } = relevant('notes', params)
    const self = agentName(e.agentId)
    const now = await $.clock.now()
    const everyone = (action === 'list' || action === 'search') && !String(scoped['path'] ?? '').trim()
    if (everyone) return result(useNotes(await allNotes($, self), { ...scoped, path: '' }, now, '').payload)
    const target = resolvePath(scoped['path'], self, spec.required?.includes('path') ?? false)
    if (MUTATIONS.includes(action) && target.agent !== self)
      throw new Error(`Change only your own notes, with a relative path. ${target.agent}'s notes are read-only here.`)
    if (!(await isSessionAgent($, self, target.agent)))
      throw new Error(`${target.agent} is not an agent of this session. Use a relative path for your own notes.`)
    const dir = await notesDir($, target.agent)
    const notes = action === 'read' ? await readNote($, dir, target.path) : await readNotes($, dir)
    const { payload, write, remove } = useNotes(notes, { ...scoped, path: target.path }, now, notesPrefix(target.agent))
    if (!write && remove === undefined) return result(payload)
    const { dir: sessionDir, state } = await session($)
    // The revision is the receipt a fork rebuilds root notes from. Subagent notes need none: they
    // live under the agent ID, which a fork shares. Its size is checked before anything changes.
    if (write) notes.set(write.path, write)
    else notes.delete(remove!)
    const revision =
      e.tool_use_id && main
        ? JSON.stringify({
            session: sessionId,
            notes: [...notes.values()],
            window: state.window,
            agents: state.agents,
          } satisfies Revision)
        : undefined
    if (revision && new TextEncoder().encode(revision).length > REVISION_LIMIT)
      throw new Error('Notes exceed 4 MB in total. Shorten or replace existing notes, then save again.')
    if (write)
      try {
        await writeNote($, dir, write)
      } catch {
        throw new Error('Note could not be saved. Retry after local storage is available.')
      }
    else
      try {
        await removeNote($, dir, remove!)
      } catch (error) {
        throw new Error(`Note could not be deleted: ${message(error)}`)
      }
    if (revision)
      try {
        await $.fs.write(await revisionPath($, e.tool_use_id!), revision)
      } catch {
        throw new Error(
          write
            ? `${payload['path']} was saved, but forks of this session will not see it. Read it back and save it again with write.`
            : `${payload['path']} was deleted, but forks of this session will still see it until your next successful write.`,
        )
      }
    if (!main && !state.agents?.includes(self)) {
      state.agents = [...(state.agents ?? []), self]
      await saveState($, sessionDir, state)
    }
    if (write && main && turn) {
      turn.group.saved = true
      turn.written = turn.group
    }
    return result(payload)
  } catch (error) {
    if (!isWrite || !main || !turn) return failure(error)
    turn.group.failed = true
    turn.written = turn.group
    // A write that fails after new_context was accepted, in the same batch, withdraws it: the model reads why.
    if (pending?.kind !== 'requested') return failure(error)
    pending = undefined
    return { deny: `${message(error)}. ${ROLLOVER_WITHDRAWN}` }
  }
}

async function callHistory($: EngineInterface, e: ToolCallInput): Promise<ToolCallResult> {
  const params = args(e, 'history')
  try {
    const help = discovery('history', params)
    if (help) return result(help)
    const { scoped } = relevant('history', params)
    const name = scoped['agent_name']
    const id = agentIdOf(typeof name === 'string' && name ? name : agentName(e.agentId))
    if (id === undefined) {
      const { state } = await session($)
      return result(useHistory(await $.session.messages(), scoped, state.window.currentWindowId))
    }
    // A subagent's transcript is its own single window.
    const found = await $.session.messages({ agentId: id })
    if ('deny' in found)
      throw new Error(`${agentName(id)}'s history is not available here. Omit agent_name to search your own.`)
    return result(useHistory(found, scoped, `agent:${id}`))
  } catch (error) {
    return failure(error)
  }
}

function showPanel($: EngineInterface, change: Partial<typeof panel>) {
  panel = { ...panel, ...change }
  $.ui.invalidate('ui.render')
}

async function childNames($: EngineInterface, dir: string, kind: 'file' | 'dir'): Promise<string[]> {
  if (!(await $.fs.exists(dir))) return []
  return (await $.fs.list(dir)).filter((entry) => entry.kind === kind).map((entry) => entry.name)
}

async function refreshPanel($: EngineInterface) {
  const base = await storageRoot($)
  const { dir, state } = await session($)
  const notes = (await childNames($, rootNotesDir(dir), 'file')).length
  const sessions = (await childNames($, `${base}/sessions`, 'dir')).length
  const records = (await childNames($, `${base}/revisions`, 'file')).length
  const { limit } = await contextUsed($)
  showPanel($, {
    status: [
      `Continuity active · window ${state.window.windowNumber + 1} · ${notes} notes in this session`,
      ...(compaction === 'blocked' ? ['Claude Code keeps plugins out of compaction here: new windows start from a short summary'] : []),
      `Reminders measure against ${limit} tokens (${compactThreshold ? 'the auto-compact threshold' : 'the model window'})`,
      `${sessions} sessions · ${records} fork records`,
    ],
  })
}

async function saveSettings($: EngineInterface) {
  await $.store.set('settings', {
    normalCompaction,
    taskCompletionRollover,
    taskBoundaryReminder,
    rolloverTail,
    reminderPoint: reminderPoints[0],
  })
  showPanel($, { message: undefined })
}

async function toggleNormalCompaction($: EngineInterface) {
  normalCompaction = !normalCompaction
  await saveSettings($)
}

/** The next preset; a value from outside the presets goes back to off. */
async function cycleTaskBoundaryReminder($: EngineInterface) {
  taskBoundaryReminder = TASK_BOUNDARY_PRESETS[TASK_BOUNDARY_PRESETS.indexOf(taskBoundaryReminder) + 1] ?? 0
  await saveSettings($)
}

async function cycleReminderPoints($: EngineInterface) {
  reminderPoints = REMINDER_POINTS[(REMINDER_POINTS.indexOf(reminderPoints) + 1) % REMINDER_POINTS.length]!
  await saveSettings($)
}

async function cycleRolloverTail($: EngineInterface) {
  rolloverTail = TAIL_MODES[(TAIL_MODES.indexOf(rolloverTail) + 1) % TAIL_MODES.length]!
  await saveSettings($)
}

/** The tool's schema follows the setting, so the model sees `resume` only where it works; a tool registered again is replaced. */
async function toggleTaskCompletionRollover($: EngineInterface) {
  taskCompletionRollover = !taskCompletionRollover
  await $.tool.register(newContextTool(taskCompletionRollover))
  await saveSettings($)
}

/** A session this recently active stays: one that saves no transcript may still be running. */
const PRUNE_GRACE_MS = 24 * 60 * 60 * 1000

/**
 * Removes stored sessions of this profile whose Claude Code transcript is gone, with their fork
 * records and the subagent notes no remaining session names. The active session, recently active
 * ones, other profiles' sessions and records a remaining fork restored from stay.
 */
async function prune($: EngineInterface): Promise<string> {
  const base = await storageRoot($)
  const projects = await transcriptsDir($)
  if (!(await $.fs.exists(projects))) return `No Claude Code transcripts found at ${projects}. Nothing was pruned.`
  const live = new Set([sessionId])
  for (const project of await childNames($, projects, 'dir'))
    for (const file of await childNames($, `${projects}/${project}`, 'file'))
      if (file.endsWith('.jsonl')) live.add(file.slice(0, -'.jsonl'.length))
  const now = await $.clock.now()
  const removed = new Set<string>()
  const kept: SessionState[] = []
  let retained = 0
  for (const id of await childNames($, `${base}/sessions`, 'dir')) {
    const dir = `${base}/sessions/${id}`
    const entries = await $.fs.list(dir)
    const stateFile = entries.find((entry) => entry.name === 'state.json')
    const state = stateFile ? (JSON.parse(await $.fs.read(`${dir}/state.json`)) as SessionState) : undefined
    const recent = entries.some((entry) => now - entry.mtimeMs < PRUNE_GRACE_MS)
    if (live.has(id) || !state || state.projects !== projects || recent) {
      if (state) kept.push(state)
      if (!live.has(id)) retained++
    } else removed.add(id)
  }
  const keptAgents = new Set(kept.flatMap((state) => state.agents ?? []))
  const keptRecords = new Set(kept.flatMap((state) => (state.restoredFrom ? [`${state.restoredFrom}.json`] : [])))
  const records: string[] = []
  for (const file of await childNames($, `${base}/revisions`, 'file')) {
    if (keptRecords.has(file)) continue
    const owner = (JSON.parse(await $.fs.read(`${base}/revisions/${file}`)) as Revision).session
    if (owner && removed.has(owner)) records.push(`${base}/revisions/${file}`)
  }
  const agents = (await childNames($, `${base}/agents`, 'dir')).filter((id) => !keptAgents.has(agentName(id)))
  const paths = [
    ...[...removed].map((id) => `${base}/sessions/${id}`),
    ...records,
    ...agents.map((id) => `${base}/agents/${id}`),
  ]
  const retainedNote = retained
    ? ` Retained ${retained} sessions without a transcript that are recent, from another profile or of unknown origin.`
    : ''
  if (!paths.length) return `Nothing to prune.${retainedNote}`
  for (let i = 0; i < paths.length; i += 200) {
    let run: { exitCode: number; stderr: string }
    try {
      run = await $.process.run(['rm', '-rf', ...paths.slice(i, i + 200)])
    } catch (error) {
      return `Prune needs the rm command, which could not run: ${message(error)}. Nothing further was removed.`
    }
    if (run.exitCode !== 0) return `Prune stopped: ${run.stderr.trim() || `rm exited ${run.exitCode}`}.`
  }
  return `Pruned ${removed.size} sessions, ${records.length} fork records and ${agents.length} subagent note sets.${retainedNote}`
}

async function confirmPrune($: EngineInterface) {
  showPanel($, { confirmPrune: false, message: 'Pruning…' })
  let outcome: string
  try {
    outcome = await prune($)
  } catch (error) {
    outcome = `Prune failed: ${message(error)}`
  }
  showPanel($, { message: outcome })
  await refreshPanel($)
}

export const register: Register = (on) => {
  // First registered is outermost: this wraps every tool's result, the plugin's own included.
  on('tool.call', async ($, e, next) => {
    // Counted as it starts, so a call that runs beside new_context is seen by it; new_context is no call of its own group.
    if (e.agentId === undefined && turn && e.tool !== NEW_CONTEXT_TOOL) turn.group.calls++
    const called = await next(e)
    return remind($, e.agentId, called)
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const [settings, found] = await Promise.all([$.store.get('settings'), $.store.get('compaction')])
    const saved = settings as
      | {
          normalCompaction?: boolean
          taskCompletionRollover?: boolean
          taskBoundaryReminder?: unknown
          rolloverTail?: unknown
          reminderPoint?: unknown
        }
      | undefined
    normalCompaction = saved?.normalCompaction === true
    taskCompletionRollover = saved?.taskCompletionRollover === true
    taskBoundaryReminder = integer(saved?.taskBoundaryReminder, 0, Number.MAX_SAFE_INTEGER, 0)
    rolloverTail = TAIL_MODES.find((mode) => mode === saved?.rolloverTail) ?? 'off'
    reminderPoints = REMINDER_POINTS.find(([reminder]) => reminder === saved?.reminderPoint) ?? REMINDER_POINTS[0]!
    compaction = found as typeof compaction
    for (const tool of [...TOOLS, newContextTool(taskCompletionRollover)]) await $.tool.register(tool)
    await $.command.register({ name: 'notes', description: 'Notes continuity status and settings' })
    return started
  })

  // A turn without tool calls gets its reminder with the prompt. Our own prompts are skipped:
  // "Continue." arrives while usage still measures the old window, and the checkpoint prompt already asks for notes.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin' && e.origin.name === 'notes-compaction') return next(e)
    // A slash command's text cannot be rewritten, so the marker waits for a plain prompt.
    let prompt = e
    if (!e.command) {
      const { dir, state } = await session($)
      if (state.unsentMarker) {
        prompt = { ...e, text: `${state.unsentMarker}\n${e.text}` }
        delete state.unsentMarker
        await saveState($, dir, state)
      }
    }
    // This runs before turn.start refreshes the threshold, which a resumed session has yet to read.
    const reminder = await refreshThreshold($)
      .then(() => dueReminder($, e.text.length))
      .catch(() => undefined)
    return next(reminder ? { ...prompt, context: [...(prompt.context ?? []), reminder] } : prompt)
  })

  // After new_context, the turn ends at its next model request, once the whole tool batch ran,
  // as Pi's new_context ends the run; the rollover then follows the turn's completion.
  // A note that failed later in that batch withdrew the request, so the turn goes on and the model sees the error.
  // Asked for with `resume: false`, the turn runs to its own end instead: the model still owes the user its reply.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) {
      batchChars = 0
      // A request that made no calls (a retry, a continued answer) leaves the latest group that did in place.
      if (turn?.group.calls) {
        turn.previous = turn.group
        turn.group = newGroup()
      }
    }
    if (e.agentId !== undefined || pending?.kind !== 'requested' || pending.opening === 'wait') return yield* next(e)
    const answer = 'Starting a new context window.'
    yield { kind: 'text', index: 0, text: answer }
    yield { kind: 'stop', stopReason: 'end_turn', usage: null }
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage: null }
  })

  // /clear ends this session in the same process, under a new ID.
  on('session.end', async ($, e, next) => {
    idleTimer?.cancel()
    sessionId = loaded = turn = freshWindowId = pending = idleCheckpointWindowId = measured = idleTimer = undefined
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    // A subagent's turn completes without clearing turn, so only the main turn is tracked.
    if (e.agentId === undefined) {
      turn = { id: e.turnId, group: newGroup() }
      idleTimer?.cancel()
    }
    // /config and /model can move the threshold between turns; the previous figure stands meanwhile.
    refreshThreshold($).catch(() => undefined)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    if (e.agentId !== undefined) return completed
    const ended = turn?.id === e.turnId ? turn : undefined
    turn = undefined
    const windowId = (await session($)).state.window.currentWindowId
    const fresh = e.reason === 'answer' && savedIn(ended?.written)
    freshWindowId = fresh ? windowId : undefined
    const was = pending
    if (was?.kind === 'checkpoint') {
      pending = undefined
      if (e.isAborted || was.windowId !== windowId) $.ui.toast('Checkpoint cancelled. The old context remains.')
      else if (fresh) roll($, was.opening, true)
      else
        $.ui.toast(
          'Rollover did not start. No fresh note was saved in the completed checkpoint. The old context remains.',
        )
    } else if (was?.kind === 'requested') {
      pending = undefined
      if (e.isAborted) $.ui.toast('Rollover cancelled by the interruption. The old context remains.')
      else if (e.reason !== 'answer') $.ui.toast('Rollover cancelled: the turn did not finish. The old context remains.')
      else roll($, was.opening, false)
    }
    armIdleRollover($)
    return completed
  })

  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    compactHookRan = true
    idleTimer?.cancel()
    if (compaction !== 'hooked') await setCompaction($, 'hooked')
    if (e.trigger === 'precompute') return next(e)
    if (pending?.kind === 'rolling') {
      const { opening, tail } = pending
      pending.answered = true
      if (!normalCompaction) return openWindow($, [], opening, tail ? tailOf(e.messages, rolloverTail, isSave) : [])
      const compacted = await next(e)
      return compacted.messages ? openWindow($, compacted.messages, opening) : compacted
    }
    // With normal compaction on, idle compaction is Claude Code's own, as in Pi. Otherwise it is handled as /compact
    // (the command.run hook): the prompt cache is still warm, so a checkpoint turn costs about what its summary would.
    // With a rollover tail, a window that holds a save needs no checkpoint: the tail carries what followed it.
    if (e.trigger === 'auto' && turn === undefined && !normalCompaction) {
      if (pending) return { skip: PENDING }
      const windowId = (await session($)).state.window.currentWindowId
      if (freshWindowId === windowId || (rolloverTail !== 'off' && savedCut(e.messages, isSave) !== undefined))
        return openWindow($, [], 'resume', tailOf(e.messages, rolloverTail, isSave))
      if (idleCheckpointWindowId !== windowId) {
        idleCheckpointWindowId = windowId
        checkpoint($, windowId, '', 'resume')
        return { skip: CHECKPOINT_FIRST }
      }
    }
    // Other compaction stays Claude Code's own; reminders and the idle checkpoint restart in the compacted context.
    // The window's marker leads it again, so the window keeps its identity and history files the summary under it.
    const compacted = await next(e)
    if (!compacted.messages) return compacted
    idleCheckpointWindowId = undefined
    const { dir, state } = await session($)
    state.reminded = afterCompaction(state.reminded)
    await saveState($, dir, state)
    const marker = windowText(ROOT, state.window, recentPaths(await readNotes($, rootNotesDir(dir)), ROOT), { repeated: true })
    return { ...compacted, messages: [{ role: 'user', text: marker, toolUses: [] }, ...compacted.messages] }
  }).catch(async ($, e, next) => {
    // A called next replays what it settled to: a rejection there is Claude Code's own compaction failing.
    if (next.called)
      try {
        await next(e)
      } catch (error) {
        return { skip: `Claude Code's compaction failed: ${message(error)}. The existing context remains.` }
      }
    return { skip: ROLLOVER_FAILED }
  })

  on('tool.call', { tool: 'mcp__notes-compaction__notes' }, ($, e) => callNotes($, e))

  on('tool.call', { tool: 'mcp__notes-compaction__history' }, ($, e) => callHistory($, e))

  on('tool.call', { tool: 'mcp__notes-compaction__new_context' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Only the main conversation can start a new context window.' }
    // Off the schema (the setting is off), a model sends the boolean as a string.
    const { resume } = e as { resume?: unknown }
    const waits = resume === false || resume === 'false'
    if (waits && !taskCompletionRollover) return { deny: WAITING_OFF }
    if (pending)
      return result({
        started: false,
        message: 'A checkpoint or rollover is already pending. Save notes and finish your response',
      })
    // A write earlier in the batch may still be saving.
    await notesQueue
    // The other calls of its own batch decide, or when it came alone, the batch before.
    if (!savedIn(turn?.group.calls ? turn.group : turn?.previous)) return { deny: NOTE_FIRST }
    pending = { kind: 'requested', opening: waits ? 'wait' : 'continue' }
    const how = normalCompaction ? 'Normal compaction will run before the new window opens' : undefined
    return result({
      started: true,
      message: waits
        ? `${how ?? 'A new window will open from your notes after this turn'}. It waits for the user: finish your reply`
        : (how ?? 'A new window will continue from your notes after this turn'),
    })
  })

  // /compact is decided here, before compaction, since Claude Code may keep plugins out of session.compact. With
  // normal compaction on it is Claude Code's own, as in Pi. The rollover's own /compact, run by this plugin, skips this hook.
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    if (normalCompaction) return next(e)
    if (pending) return { text: PENDING }
    const windowId = (await session($)).state.window.currentWindowId
    const instructions = e.args.trim()
    if (!instructions && (freshWindowId === windowId || (await carriesFromSave($)))) {
      roll($, 'wait', true)
      return { text: 'Opening a new window from your notes.' }
    }
    checkpoint($, windowId, instructions ? `\n\nCheckpoint guidance:\n${instructions}` : '', 'wait')
    return { text: CHECKPOINT_FIRST }
  }).catch(() => ({ text: ROLLOVER_FAILED }))

  on('command.run', { command: 'notes' }, async ($, e) => {
    if (e.args.trim()) return { text: 'Use /notes to open the notes panel.' }
    showPanel($, { confirmPrune: false, message: undefined })
    await refreshPanel($)
    await $.ui.open({ id: PANE, title: 'Notes continuity' })
    return { text: 'Notes panel opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const prune = panel.confirmPrune
      ? h(
          Box,
          { flexDirection: 'row', gap: 1 },
          h(
            Button,
            { key: 'confirm', hotkey: 'y', variant: 'primary', onPress: () => void confirmPrune($) },
            'Confirm prune',
          ),
          h(Button, { key: 'cancel', hotkey: 'c', onPress: () => showPanel($, { confirmPrune: false }) }, 'Cancel'),
        )
      : h(
          Button,
          { key: 'prune', hotkey: 'p', onPress: () => showPanel($, { confirmPrune: true, message: undefined }) },
          'Prune missing sessions',
        )
    return h(
      Box,
      { flexDirection: 'column' },
      ...panel.status.map((line) => h(Text, null, line)),
      h(
        Button,
        { key: 'normal', hotkey: 'n', onPress: () => void toggleNormalCompaction($) },
        `Normal compaction before new windows: ${normalCompaction ? 'on' : 'off'}`,
      ),
      h(
        Button,
        { key: 'waits', hotkey: 't', onPress: () => void toggleTaskCompletionRollover($) },
        `Task-completion rollover: ${taskCompletionRollover ? 'on' : 'off'}`,
      ),
      h(
        Button,
        { key: 'reminders', hotkey: 'm', onPress: () => void cycleReminderPoints($) },
        `Rollover reminders: at ${reminderPoints[0]}% and ${reminderPoints[1]}%`,
      ),
      h(
        Button,
        { key: 'boundary', hotkey: 'b', onPress: () => void cycleTaskBoundaryReminder($) },
        `Task-boundary reminder: ${taskBoundaryReminder ? `at ${tokenLabel(taskBoundaryReminder)} tokens` : 'off'}`,
      ),
      h(
        Button,
        { key: 'tail', hotkey: 'r', onPress: () => void cycleRolloverTail($) },
        `Rollover tail: ${rolloverTail}`,
      ),
      prune,
      panel.confirmPrune &&
        h(Text, { dimColor: true }, 'Removes stored notes of sessions whose Claude Code transcript no longer exists.'),
      panel.message && h(Text, { dimColor: true }, panel.message),
      h(Button, { key: 'close', hotkey: 'x', role: 'dismiss', onPress: () => void $.ui.close({ id: PANE }) }, 'Close'),
    ) as RenderElement
  })

  on('tool.call', { tool: 'mcp__notes-compaction__get_context_remaining' }, async ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Context usage is reported for the main conversation only.' }
    const { state } = await session($)
    const { limit, tokens } = await contextUsed($)
    const remainingTokens = typeof tokens === 'number' && limit > 0 ? Math.max(0, limit - tokens) : null
    return result({
      contextWindow: limit,
      windowId: state.window.currentWindowId,
      remainingTokens,
      remainingPercent: remainingTokens === null ? null : Math.round((remainingTokens / limit) * 1000) / 10,
    })
  })
}
