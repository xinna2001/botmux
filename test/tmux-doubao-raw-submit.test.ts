import { afterEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const hasTmux = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();
let root: string | undefined;
let socket: string | undefined;
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket!, ...args],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
afterEach(() => {
  if (socket) { try { tmux('kill-server'); } catch { } }
  if (root) rmSync(root, { recursive: true, force: true });
  socket = root = undefined;
});

it.skipIf(!hasTmux).each(['h', 'l'])('keeps the real Ctrl-S byte after a large raw Doubao input (paste mode %s)', async mode => {
  root = mkdtempSync(join(tmpdir(), 'doubao-raw-'));
  socket = `doubao-raw-${process.pid}-${Date.now()}`;
  const output = join(root, 'bytes');
  const ready = join(root, 'ready');
  const script = join(root, 'capture.mjs');
  writeFileSync(script, `import { appendFileSync, writeFileSync } from 'node:fs';
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004' + process.argv[4]);
writeFileSync(process.argv[3], 'ready');
process.stdin.on('data', data => appendFileSync(process.argv[2], data));
`);
  const { command, prefixArgs } = tsRunnerPrefix();
  const pane = tmux('-f', '/dev/null', 'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'fixture',
    command, ...prefixArgs, script, output, ready, mode).trim();
  const waitFor = async (condition: () => boolean) => {
    const end = Date.now() + 5000;
    while (!condition() && Date.now() < end) await delay(20);
    expect(condition()).toBe(true);
  };
  await waitFor(() => existsSync(ready));
  const backend = new TmuxPipeBackend(pane, { socketName: socket });
  const text = '中文😀\n' + 'x'.repeat(140_000) + ';\n\x13';
  expect(backend.sendUnbracketedText(text)).toBe(true);
  await waitFor(() => existsSync(output) && readFileSync(output).length >= Buffer.byteLength(text));
  await delay(100);
  expect(readFileSync(output)).toEqual(Buffer.from(text));
  expect(tmux('list-buffers')).toBe('');
  expect(backend.sendUnbracketedText('\x13')).toBe(true);
  await waitFor(() => readFileSync(output).length > Buffer.byteLength(text));
  expect(readFileSync(output)).toEqual(Buffer.from(text + '\x13'));
  const legacy = mode === 'h' ? '\x1b[200~legacy\x1b[201~' : 'legacy';
  expect(backend.pasteText('legacy')).toBe(true);
  await waitFor(() => readFileSync(output).length >= Buffer.byteLength(text + '\x13' + legacy));
  expect(readFileSync(output)).toEqual(Buffer.from(text + '\x13' + legacy));
  tmux('kill-session', '-t', 'fixture');
  expect(backend.sendUnbracketedText('must not send\x13')).toBe(false);
}, 30_000);
