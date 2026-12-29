import dgram from 'node:dgram';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';

const dataDir = join(homedir(), '.gemini', 'config', 'plugin_data', 'codex-micro-agy');
const statePath = join(dataDir, 'hook-state.json');
const runtimePath = join(dataDir, 'runtime.json');
const maxConversations = 24;
const trackedEvents = new Set([
  'SessionStart',
  'PreInvocation',
  'PreToolUse',
  'PostToolUse',
  'PostInvocation',
  'Stop',
]);

function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(path, data) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

function hasExplicitError(payload) {
  const exitCode = payload.exitCode ?? payload.exitStatus ?? payload.toolResult?.exitCode;
  return Boolean(
    payload.error ||
    payload.toolResult?.error ||
    (exitCode !== undefined && exitCode !== null && exitCode !== '' && Number.isFinite(Number(exitCode)) && Number(exitCode) !== 0)
  );
}

function isCanceled(payload, stopReason = '') {
  return Boolean(
    payload.canceled === true ||
    payload.cancelled === true ||
    /CANCEL/.test(stopReason)
  );
}

function extractToolName(payload) {
  const raw = payload.toolCall?.name ?? payload.toolName;
  if (typeof raw !== 'string' || !/^[\w.:/-]{1,160}$/.test(raw)) {
    return null;
  }
  return raw.toLowerCase().replace(/^(?:client:|mcp:[^:]+:|default_api:|cortex_step_type_)+/, '');
}

function deriveNextEntry(payload, prev, now) {
  const event = payload.hookEventName;
  const cwd = typeof payload.cwd === 'string' && payload.cwd
    ? payload.cwd
    : (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
        ? payload.workspacePaths[0]
        : prev?.cwd ?? '');
  const workspaceName = cwd ? (basename(cwd) || cwd) : (prev?.workspaceName ?? '');
  const tool = extractToolName(payload) ?? prev?.tool ?? null;
  const stopReason = String(payload.terminationReason || '')
    .toUpperCase()
    .replace(/^EXECUTOR_TERMINATION_REASON_/, '');

  let phase = prev?.phase ?? 'idle';
  let unread = Boolean(prev?.unread);
  let lastStopAt = prev?.lastStopAt ?? null;

  switch (event) {
    case 'SessionStart':
      phase = 'idle';
      unread = false;
      break;
    case 'PreInvocation':
      phase = 'thinking';
      unread = false;
      break;
    case 'PreToolUse':
      phase = 'tool';
      unread = false;
      break;
    case 'PostToolUse':
    case 'PostInvocation':
      phase = hasExplicitError(payload) ? 'error' : 'thinking';
      unread = false;
      break;
    case 'Stop':
      lastStopAt = now;
      if (hasExplicitError(payload) || /ERROR|FAIL|^MAX_|TERMINAL_CUSTOM_HOOK/.test(stopReason)) {
        phase = 'error';
        unread = true;
      } else if (isCanceled(payload, stopReason)) {
        phase = 'idle';
        unread = false;
      } else {
        phase = 'done';
        unread = true;
      }
      break;
    default:
      break;
  }

  return {
    conversationId: payload.conversationId ?? payload.conversation_id,
    cwd,
    workspaceName,
    modelName: typeof payload.modelName === 'string' ? payload.modelName : (prev?.modelName ?? ''),
    phase,
    tool,
    lastEvent: event,
    updatedAt: now,
    lastStopAt,
    unread,
  };
}

function notifySidecar() {
  return new Promise((resolve) => {
    const runtime = readJsonSafe(runtimePath, null);
    const port = Number(runtime?.udpPort);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      resolve();
      return;
    }
    const sock = dgram.createSocket('udp4');
    let settled = false;
    let timer;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { sock.close(); } catch {}
      resolve();
    };
    timer = setTimeout(done, 100);
    timer.unref?.();
    sock.once('error', done);
    const buf = Buffer.from('refresh');
    try {
      sock.send(buf, port, '127.0.0.1', done);
    } catch {
      done();
    }
  });
}

export function applyHookPayload(payload) {
  const event = payload?.hookEventName;
  const conversationId = payload?.conversationId ?? payload?.conversation_id;
  if (!trackedEvents.has(event) || typeof conversationId !== 'string' || !conversationId) {
    return { updated: false };
  }

  const now = Date.now();
  const state = readJsonSafe(statePath, { version: 1, conversations: {} });
  if (!state.conversations || typeof state.conversations !== 'object') {
    state.conversations = {};
  }

  const prev = state.conversations[conversationId];
  const nextEntry = deriveNextEntry(payload, prev, now);
  state.conversations[conversationId] = nextEntry;
  state.activeConversationId = conversationId;
  state.updatedAt = now;

  // Prune oldest entries beyond maxConversations
  const entries = Object.entries(state.conversations)
    .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
    .slice(0, maxConversations);
  state.conversations = Object.fromEntries(entries);

  writeJsonAtomic(statePath, state);
  return { updated: true, conversationId, entry: nextEntry };
}

async function main() {
  const raw = readFileSync(0, 'utf8');
  if (!raw.trim()) return;
  const payload = JSON.parse(raw);
  const res = applyHookPayload(payload);
  if (!res.updated) return;
  await notifySidecar();
}

const isDirectCli = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectCli) {
  main().catch(() => {
    // Hooks must never block or fail Antigravity execution.
  });
}
