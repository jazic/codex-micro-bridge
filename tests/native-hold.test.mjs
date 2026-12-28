// Builds the macOS helper with its key output and device access replaced, so no real key is sent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../native/hid/macos/codex_micro_hid.m', import.meta.url));
const FAKES = `
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/hid/IOHIDManager.h>
#include <stdio.h>
void FakePost(CGEventTapLocation tap, CGEventRef ev) {
  printf("{\\"type\\":\\"posted\\",\\"key\\":%lld,\\"down\\":%s,\\"flags\\":%llu}\\n",
         CGEventGetIntegerValueField(ev, kCGKeyboardEventKeycode),
         CGEventGetType(ev) == kCGEventKeyDown ? "true" : "false", CGEventGetFlags(ev));
  fflush(stdout);
}
IOReturn FakeOpen(IOHIDManagerRef m, IOOptionBits o) { return kIOReturnSuccess; }
IOReturn FakeClose(IOHIDManagerRef m, IOOptionBits o) { return kIOReturnSuccess; }
void FakeSchedule(IOHIDManagerRef m, CFRunLoopRef r, CFStringRef mode) {}
void FakeUnschedule(IOHIDManagerRef m, CFRunLoopRef r, CFStringRef mode) {}
`;

test('macOS helper: a held key is released on key-up, end of input and stop signal', { skip: process.platform !== 'darwin' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-micro-hold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fakes.m'), FAKES);
  const bin = join(dir, 'helper');
  const frameworks = ['Foundation', 'AppKit', 'ApplicationServices', 'CoreFoundation', 'CoreGraphics', 'IOKit'];
  execFileSync('clang', [
    '-Wall', '-fobjc-arc', '-DCGEventPost=FakePost', '-DIOHIDManagerOpen=FakeOpen', '-DIOHIDManagerClose=FakeClose',
    '-DIOHIDManagerScheduleWithRunLoop=FakeSchedule', '-DIOHIDManagerUnscheduleFromRunLoop=FakeUnschedule',
    ...frameworks.flatMap((f) => ['-framework', f]), SOURCE, '-o', bin, '-x', 'objective-c', join(dir, 'fakes.m'),
  ]);

  const FN = 0x800000;
  const down = { type: 'posted', key: 79, down: true, flags: FN };
  const up = { ...down, down: false };
  const run = async (commands, finish) => {
    const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const posted = () => out.split('\n').filter((l) => l.includes('"posted"')).map((l) => JSON.parse(l));
    const closed = new Promise((resolve) => child.on('close', resolve));
    for (const cmd of commands) child.stdin.write(`${JSON.stringify({ keyCode: 79, flags: ['fn'], ...cmd })}\n`);
    for (let i = 0; i < 100 && !posted().length; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100));
    const before = posted();
    finish(child);
    await closed;
    return [before, posted().slice(before.length)];
  };
  const hold = { cmd: 'keystroke', hold: true };
  const eof = (child) => child.stdin.end();

  assert.deepEqual(await run([hold, { cmd: 'release_key' }], eof), [[down, up], []]);
  assert.deepEqual(await run([hold], eof), [[down], [up]]);
  assert.deepEqual(await run([hold], (child) => child.kill('SIGTERM')), [[down], [up]]);
  assert.deepEqual(await run([{ cmd: 'keystroke' }], eof), [[down, up], []]);

  // activate_app rejects leading `-` (option injection guard).
  const badAppChild = spawn(bin, [], { stdio: ['pipe', 'pipe', 'inherit'] });
  let badAppOut = '';
  badAppChild.stdout.on('data', (chunk) => (badAppOut += chunk));
  const badAppClosed = new Promise((resolve) => badAppChild.on('close', resolve));
  badAppChild.stdin.write(`${JSON.stringify({ cmd: 'activate_app', name: '-e' })}\n`);
  badAppChild.stdin.end();
  await badAppClosed;
  const errLines = badAppOut.split('\n').filter((l) => l.includes('"cmd_error"')).map((l) => JSON.parse(l));
  assert.deepEqual(errLines, [{ type: 'cmd_error', cmd: 'activate_app', error: 'invalid_app_name' }]);
});
