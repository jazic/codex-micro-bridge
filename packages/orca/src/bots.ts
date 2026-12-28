// Bot and bot chat key targets. The plugin host API cannot list or open bot chats, so this uses the `orca` CLI.
// A target shares the pin list with agent ids: `bot:<bot id>` or `botchat:<bot id>:<chat id>`.
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import type { MicroBot } from './protocol'

export function orcaCliCandidates(): string[] {
  const winLocal = process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
    : ''
  const raw = process.platform === 'win32'
    ? [process.env.ORCA_CLI_COMMAND || '', winLocal, 'orca.exe', 'orca']
    : [process.env.ORCA_CLI_COMMAND || '', '/Applications/Orca.app/Contents/Resources/bin/orca', 'orca']
  return raw.filter((v, i, arr) => v && arr.indexOf(v) === i)
}

function runOrca(args: string[]): Promise<any> {
  if (process.env.MICRO_ORCA_NO_HARDWARE === '1') return Promise.reject(new Error('Orca CLI is off in no-hardware mode'))
  const tryBin = (bins: string[]): Promise<any> =>
    new Promise((resolve, reject) => {
      if (!bins.length) return reject(new Error('The orca command was not found'))
      execFile(bins[0], [...args, '--json'], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (err: any, stdout: any) => {
        if (err?.code === 'ENOENT') return resolve(tryBin(bins.slice(1)))
        try {
          // A refused command exits 1 but still prints its reason as JSON.
          const reply = JSON.parse(String(stdout))
          if (reply.ok) resolve(reply.result)
          else reject(new Error(reply.error?.message || 'Orca refused the command'))
        } catch {
          reject(new Error(err?.killed ? 'Orca did not answer in time' : err?.message || 'Orca sent an unreadable answer'))
        }
      })
    })
  return tryBin(orcaCliCandidates())
}

function openLink(url: string): Promise<void> {
  if (process.platform !== 'darwin') return Promise.reject(new Error('Bots on a paired server can only be opened on a Mac.'))
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', [url], { timeout: 8000 }, (err: any) => (err ? reject(new Error('macOS could not open the Orca link.')) : resolve()))
  })
}

// Tests replace these.
export const cli = { run: runOrca, openLink }

// Reject leading `-`, whitespace, and control characters while allowing real Orca IDs, UUIDs, and session IDs.
const SAFE_BOT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,255}$/
const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/
const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,255}$/

export function isSafeBotId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_BOT_ID_RE.test(value)
}

export function isSafeChatId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_CHAT_ID_RE.test(value)
}

export function isSafeServerName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SERVER_NAME_RE.test(value)
}

export function parseBotTarget(id: string | null | undefined): { botId: string; chatId: string | null } | null {
  const m = /^(?:bot:([^:]+)|botchat:([^:]+):(.+))$/.exec(id || '')
  if (!m) return null
  const botId = m[1] || m[2]
  const chatId = m[3] || null
  if (!isSafeBotId(botId)) return null
  if (chatId !== null && !isSafeChatId(chatId)) return null
  return { botId, chatId }
}

export function isSafeAgentId(value: unknown): value is string {
  if (typeof value !== 'string' || !value) return false
  if (value.startsWith('bot:') || value.startsWith('botchat:')) {
    return parseBotTarget(value) !== null
  }
  return SAFE_AGENT_ID_RE.test(value)
}

const chatsOf = async (botId: string): Promise<any[]> => {
  if (!isSafeBotId(botId)) throw new Error('Invalid bot identifier')
  return (await cli.run(['bot', 'chats', '--bot', botId])).chats || []
}

export async function loadBots(previous: MicroBot[]): Promise<MicroBot[]> {
  const { bots = [], unreachable = [] } = await cli.run(['bot', 'list'])
  // A server that is down drops its bots from the list; keep the ones already known.
  const missing = previous.filter((p) => unreachable.some((s: any) => s.name === p.server) && !bots.some((b: any) => b.id === p.id))
  const validBots = bots.filter((b: any) => {
    if (!isSafeBotId(String(b?.id ?? ''))) return false
    const serverName = b?.server?.name
    if (serverName !== undefined && serverName !== null && serverName !== '' && !isSafeServerName(String(serverName))) {
      return false
    }
    return true
  })
  const loaded: MicroBot[] = await Promise.all(
    validBots.map(async (b: any): Promise<MicroBot> => {
      const serverName = b.server?.name ? String(b.server.name) : null
      const bot: MicroBot = { id: String(b.id), name: String(b.name), server: serverName, homeChatId: null, chats: [] }
      if (bot.server) return bot
      try {
        const chats = (await chatsOf(bot.id)).filter((c) => isSafeChatId(String(c?.id ?? '')))
        bot.homeChatId = chats.find((c) => c.home)?.id || null
        bot.chats = chats.filter((c) => !c.home).map((c) => ({ id: String(c.id), title: String(c.title || 'Untitled chat') }))
        return bot
      } catch {
        return previous.find((p) => p.id === bot.id) || bot
      }
    })
  )
  return [...loaded, ...missing]
}

/**
 * Opens the target in Orca's main window; throws a message fit to show the user. 'requested' means
 * Orca took a link to a bot on a paired server, which it opens without reporting back.
 */
export async function openBotTarget(id: string, stillWanted: () => boolean = () => true): Promise<'focused' | 'requested' | null> {
  const target = parseBotTarget(id)
  if (!target) throw new Error('This key has no bot chat')
  let chatId = target.chatId
  try {
    // Home chats get replaced, so look the current one up on every press.
    if (!chatId) chatId = (await chatsOf(target.botId)).find((c) => c.home)?.id || null
    if (!chatId) throw new Error('This bot has no Home chat right now.')
    if (!isSafeChatId(chatId)) throw new Error('Invalid chat identifier.')
    if (!stillWanted()) return null
    // `orca bot chats open` does not accept `--`, so strict leading-`-` rejection above guards positional `chatId`.
    const opened = await cli.run(['bot', 'chats', 'open', chatId, '--bot', target.botId, '--focus'])
    if (!opened?.focused) throw new Error('Orca opened the chat but could not switch to it.')
    return stillWanted() ? 'focused' : null
  } catch (e) {
    const message = (e as Error)?.message || String(e)
    if (/^No bot named/.test(message)) return openRemoteBot(target, stillWanted)
    if (/ has no chat /.test(message)) throw new Error('This chat no longer exists. Pick another target for the key.')
    throw e
  }
}

// The CLI cannot focus a chat that lives on a paired server, but Orca's own link opens that bot's Home chat.
async function openRemoteBot(target: { botId: string; chatId: string | null }, stillWanted: () => boolean): Promise<'requested' | null> {
  const { bots = [], unreachable = [] } = await cli.run(['bot', 'list'])
  const bot = target.chatId ? null : bots.find((b: any) => b.id === target.botId && b.server)
  if (!bot) {
    throw new Error(
      unreachable.length
        ? `This bot was not found, and Orca cannot reach ${unreachable.map((s: any) => s.name).join(', ')} right now.`
        : 'This bot no longer exists. Pick another target for the key.'
    )
  }
  if (!stillWanted()) return null
  await cli.openLink(`orca://bot/${encodeURIComponent(target.botId)}`)
  return stillWanted() ? 'requested' : null
}

export interface BotWork {
  /** Open and closed items by status; null when they could not be read. */
  counts: Record<string, number> | null
  /** Home chat state, read here only for bots on a paired server. */
  state: string
}

export async function loadBotWork(bot: MicroBot): Promise<BotWork> {
  if (!isSafeBotId(bot.id)) return { counts: null, state: '' }
  if (bot.server && !isSafeServerName(bot.server)) return { counts: null, state: '' }
  const env = bot.server ? ['--environment', bot.server] : []
  const homeState = async () => {
    const [{ chats = [] }, states] = await Promise.all([cli.run(['bot', 'chats', '--bot', bot.id, ...env]), loadChatStates(env)])
    return states.get(chats.find((c: any) => c.home)?.id)?.state || ''
  }
  const [counts, state] = await Promise.all([
    // `counts` covers every item, so one row is enough.
    cli.run(['bot', 'item', 'list', '--bot', bot.id, '--limit', '1', ...env]).then((r) => r?.counts || null).catch(() => null),
    bot.server ? homeState().catch(() => '') : ''
  ])
  return { counts, state }
}

/** The key's color phase and the words for its card. */
export function describeBotWork(counts: BotWork['counts'] | undefined, state: string): { phase: string; tasks: string } {
  const n = (status: string) => counts?.[status] || 0
  const chatWaits = state === 'blocked' || state === 'waiting'
  const phase =
    n('needs_you') || chatWaits ? 'bot_needs_you'
    : !counts ? 'bot_unknown'
    : n('in_progress') ? 'bot_in_progress'
    : n('waiting') || n('planned') ? 'bot_waiting'
    : 'bot_none'
  const parts = [
    n('needs_you') && `${n('needs_you')} ${n('needs_you') === 1 ? 'needs' : 'need'} you`,
    n('in_progress') && `${n('in_progress')} in progress`,
    n('waiting') && `${n('waiting')} waiting`,
    n('planned') && `${n('planned')} planned`
  ].filter(Boolean)
  const tasks = !counts ? 'Tasks unknown right now' : parts.length ? parts.join(', ') : 'No open tasks'
  return { phase, tasks: tasks + (chatWaits ? ' · chat is waiting for you' : state === 'working' ? ' · chat is working' : '') }
}

export async function loadChatStates(env: string[] = []): Promise<Map<string, { state: string; updatedAt: number }>> {
  const { agents = [] } = await cli.run(['agent', 'list', ...env])
  return new Map(
    agents.map((a: any) => [String(a.orcaSessionId), { state: String(a.state || ''), updatedAt: Number(a.updatedAt || 0) }])
  )
}
