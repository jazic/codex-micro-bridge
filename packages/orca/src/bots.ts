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

// Tests replace `run`.
export const cli = { run: runOrca }

export function parseBotTarget(id: string | null | undefined): { botId: string; chatId: string | null } | null {
  const m = /^(?:bot:([^:]+)|botchat:([^:]+):(.+))$/.exec(id || '')
  return m ? { botId: m[1] || m[2], chatId: m[3] || null } : null
}

const chatsOf = async (botId: string): Promise<any[]> => (await cli.run(['bot', 'chats', '--bot', botId])).chats || []

export async function loadBots(previous: MicroBot[]): Promise<MicroBot[]> {
  const { bots = [] } = await cli.run(['bot', 'list'])
  return Promise.all(
    bots.map(async (b: any): Promise<MicroBot> => {
      const bot: MicroBot = { id: String(b.id), name: String(b.name), server: b.server?.name || null, homeChatId: null, chats: [] }
      if (bot.server) return bot
      try {
        const chats = await chatsOf(bot.id)
        bot.homeChatId = chats.find((c) => c.home)?.id || null
        bot.chats = chats.filter((c) => !c.home).map((c) => ({ id: String(c.id), title: String(c.title || 'Untitled chat') }))
        return bot
      } catch {
        return previous.find((p) => p.id === bot.id) || bot
      }
    })
  )
}

/** Opens the target and makes it Orca's active tab; throws a message fit to show the user. */
export async function openBotTarget(id: string, stillWanted: () => boolean = () => true): Promise<boolean> {
  const target = parseBotTarget(id)
  if (!target) throw new Error('This key has no bot chat')
  let chatId = target.chatId
  try {
    // Home chats get replaced, so look the current one up on every press.
    if (!chatId) chatId = (await chatsOf(target.botId)).find((c) => c.home)?.id || null
    if (!chatId) throw new Error('This bot has no Home chat right now.')
    if (!stillWanted()) return false
    const opened = await cli.run(['bot', 'chats', 'open', chatId, '--bot', target.botId, '--focus'])
    if (!opened?.focused) throw new Error('Orca opened the chat but could not switch to it.')
    return stillWanted()
  } catch (e) {
    const message = (e as Error)?.message || String(e)
    if (/^No bot named/.test(message)) throw new Error('This bot is not on this Mac any more. Pick another target for the key.')
    if (/ has no chat /.test(message)) throw new Error('This chat no longer exists. Pick another target for the key.')
    throw e
  }
}

export async function loadChatStates(): Promise<Map<string, { state: string; updatedAt: number }>> {
  const { agents = [] } = await cli.run(['agent', 'list'])
  return new Map(
    agents.map((a: any) => [String(a.orcaSessionId), { state: String(a.state || ''), updatedAt: Number(a.updatedAt || 0) }])
  )
}
