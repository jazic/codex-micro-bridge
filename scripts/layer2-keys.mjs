#!/usr/bin/env node
// Gives layer 2 of a Codex Micro the same keys, dial and joystick as layer 1. Nothing else changes.
//
//   node scripts/layer2-keys.mjs --file <keymap.json>   dry run on a saved copy, no device needed
//   node scripts/layer2-keys.mjs                        dry run on the device (reads only)
//   node scripts/layer2-keys.mjs --apply                back up, write once, read back and compare
//   node scripts/layer2-keys.mjs --restore <backup>     put a backup back, with the same checks
//   --helper <path>  the codex-micro-hid binary (default: packages/orca/native/codex-micro-hid)
//
// Quit the input app and ChatGPT, and disable the plugin, before --apply or --restore: long
// messages from two programs can mix on the wire.
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';

const FILE = 'keymap.json';
// Half of what the input app sends at once, so the helper's own framing stays well inside the limit.
const CHUNK = 1536;
const sha1 = (data) => createHash('sha1').update(data).digest('hex');

/** The new file for `raw`, plus every value that changes. Refuses anything it does not recognise. */
export function planLayer2(raw) {
  const text = raw.toString('utf8');
  const doc = JSON.parse(text);
  if (JSON.stringify(doc) !== text) throw new Error('This file would not survive a rewrite unchanged. Stopped.');
  const profile = doc.profiles?.find((p) => p.id === doc.activeProfileId);
  const [from, to] = profile?.layers ?? [];
  if (!from || !to) throw new Error('The active profile needs at least two layers.');
  const { keymap, encoders, joystick } = from.layout;
  const codes = [...keymap.flat(), ...encoders.flat()];
  if (codes.length !== 16 || !codes.every((k) => k.startsWith('KV_OAI_')) || joystick?.type !== 'VENDOR') {
    throw new Error('Layer 1 does not hold the 13 Codex keys, dial and joystick, so it cannot be copied.');
  }
  const next = { keymap, encoders, joystick };
  const changes = Object.keys(next)
    .filter((k) => !isDeepStrictEqual(to.layout[k], next[k]))
    .map((k) => ({ path: `${profile.name} > layer 2 > ${k}`, before: to.layout[k], after: next[k] }));
  Object.assign(to.layout, structuredClone(next));
  return { data: Buffer.from(JSON.stringify(doc)), changes };
}

/** `call(method, params)` resolves with the device's result. */
export async function readKeymap(call) {
  const listed = (await call('fs.list')).find((f) => f.name === FILE);
  if (!listed) throw new Error(`The device has no ${FILE}.`);
  const parts = [];
  let offset = 0;
  while (offset < listed.size) {
    const { data } = await call('fs.readbin', { file: FILE, offset, len: Math.min(CHUNK, listed.size - offset) });
    const part = Buffer.from(data, 'base64');
    if (!part.length) throw new Error('The device stopped sending the keymap halfway.');
    parts.push(part);
    offset += part.length;
  }
  const raw = Buffer.concat(parts);
  if (sha1(raw) !== listed.checksum) throw new Error('The keymap arrived damaged (checksum differs). Try again.');
  return raw;
}

export async function writeKeymap(call, data) {
  // The helper sends "/" as "\/", which is untested on the device. Plain keymaps never contain it.
  if (data.toString('base64').includes('/')) throw new Error('This keymap has characters this script cannot send safely. Nothing was written.');
  for (let offset = 0; offset < data.length; offset += CHUNK) {
    await call('fs.writebin', {
      file: FILE,
      data: data.subarray(offset, offset + CHUNK).toString('base64'),
      append: true,
      completed: offset + CHUNK >= data.length,
      offset,
    });
  }
  if (!(await readKeymap(call)).equals(data)) throw new Error('The device does not hold what was written.');
}

function openDevice(helper) {
  const proc = spawn(helper, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  // Far from the small ids the plugin and the input app use, so replies cannot be mixed up.
  let id = 700_000_000 + Math.floor(Math.random() * 1e6) * 100;
  let onConnected;
  const connected = new Promise((resolve, reject) => {
    onConnected = resolve;
    proc.on('error', reject);
    setTimeout(() => reject(new Error('No Codex Micro found in 5 seconds.')), 5000).unref();
  });
  createInterface({ input: proc.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.type === 'device_connected') {
      if (msg.device.deviceKind === 'codex_micro') onConnected();
      return;
    }
    const reply = msg.type === 'rpc_rx' ? msg.json : null;
    const pending = reply && waiting.get(reply.id);
    if (!pending) return;
    waiting.delete(reply.id);
    if (reply.error) pending.reject(new Error(`${pending.method}: ${reply.error.message}`));
    else pending.resolve(reply.result);
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const json = { id: ++id, method, ...(params && { params }) };
      waiting.set(json.id, { method, resolve, reject });
      setTimeout(() => waiting.delete(json.id) && reject(new Error(`${method}: no answer in 10 seconds.`)), 10_000).unref();
      proc.stdin.write(`${JSON.stringify({ cmd: 'send_rpc', json })}\n`);
    });
  return { connected, call, close: () => proc.stdin.end() };
}

function othersRunning() {
  const list = execFileSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8' }).split('\n');
  const names = { 'input.app/Contents/MacOS/input': 'the input app', 'ChatGPT.app/Contents/MacOS/ChatGPT': 'ChatGPT', 'codex-micro-hid': 'the Orca plugin' };
  return Object.keys(names).filter((n) => list.some((c) => c.endsWith(n))).map((n) => names[n]);
}

async function main(args) {
  const value = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return null;
    if (!args[i + 1]) throw new Error(`${flag} needs a path.`);
    return args[i + 1];
  };
  const show = ({ data, changes }, raw) => {
    console.log(`now   ${raw.length} bytes, sha1 ${sha1(raw)}\nafter ${data.length} bytes, sha1 ${sha1(data)}\n`);
    if (!changes.length) console.log('Layer 2 already has these keys. Nothing to do.');
    for (const c of changes) console.log(`${c.path}\n  - ${JSON.stringify(c.before)}\n  + ${JSON.stringify(c.after)}`);
  };

  const file = value('--file');
  if (file) {
    const raw = readFileSync(file);
    show(planLayer2(raw), raw);
    console.log('\nDry run on a file. Nothing was written.');
    return;
  }

  const restore = value('--restore');
  const write = Boolean(restore) || args.includes('--apply');
  if (write && othersRunning().length) throw new Error(`Close these first: ${othersRunning().join(', ')}.`);
  const wanted = restore && readFileSync(restore);
  if (wanted && !JSON.parse(wanted.toString('utf8')).profiles) throw new Error('That backup is not a keymap.');

  const device = openDevice(value('--helper') ?? fileURLToPath(new URL('../packages/orca/native/codex-micro-hid', import.meta.url)));
  try {
    await device.connected;
    const raw = await readKeymap(device.call);
    const plan = wanted ? { data: wanted, changes: [{ path: 'whole keymap', before: sha1(raw), after: sha1(wanted) }] } : planLayer2(raw);
    show(plan, raw);
    if (!write) return console.log('\nDry run. Nothing was written.');
    if (plan.data.equals(raw)) return;
    const dir = join(homedir(), '.config', 'codex-micro-orca', 'keymap-backups');
    const backup = join(dir, `keymap-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(backup, raw, { flag: 'wx' });
    console.log(`\nBackup: ${backup}\nUndo:   node scripts/layer2-keys.mjs --restore '${backup}'`);
    await writeKeymap(device.call, plan.data);
    console.log('Written, read back, and identical.');
  } finally {
    device.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (e) => {
      console.error(e.message);
      process.exit(1);
    }
  );
}
