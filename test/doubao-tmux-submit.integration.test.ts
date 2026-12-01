import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TmuxPipeBackend } from '../src/adapters/backend/tmux-pipe-backend.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { writeFakeDoubaoTui } from './helpers/fake-doubao-tui.js';

const tmuxAvailable = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; }
  catch { return false; }
})();

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao literal tmux submission', () => {
  it('delivers multiline Unicode and the actual C-s byte without caret notation or paste framing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doubao-submit-bytes-'));
    const socketRoot = mkdtempSync('/tmp/bmx-dsb-');
    const env = privateTmuxEnv(socketRoot);
    delete env.BOTMUX_TMUX_SOCKET;
    vi.stubEnv('TMUX_TMPDIR', socketRoot);
    vi.stubEnv('BOTMUX_TMUX_SOCKET', undefined);
    const run = (args: string[]) => execFileSync('tmux', ['-L', 'botmux', ...args], {
      env, encoding: 'utf8', timeout: 5_000,
    });
    const waitFor = async (check: () => boolean) => {
      const deadline = Date.now() + 5_000;
      while (!check()) {
        if (Date.now() >= deadline) throw new Error('private tmux input did not arrive');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    };
    try {
      const systemDir = join(root, 'system');
      mkdirSync(systemDir, { recursive: true });
      const inputLog = join(root, 'input.jsonl');
      const fake = writeFakeDoubaoTui(root, { systemDir, ctlDir: join(root, 'ctl'), inputLog });
      run(['new-session', '-d', '-s', 'submit', fake]);
      await waitFor(() => run(['capture-pane', '-p', '-t', 'submit:0.0']).includes('Ask Doubao'));
      const backend = new TmuxPipeBackend('submit:0.0', { socketName: 'botmux' });
      const payload = '<user_message>第一行\nsecond line "quoted"</user_message>';
      expect(backend.sendUnbracketedText(payload + '\x13')).toBe(true);
      const assignment = join(systemDir, 'assignment.md');
      await waitFor(() => existsSync(assignment) && readFileSync(assignment, 'utf8').includes(payload));
      const received = readFileSync(inputLog, 'utf8').trim().split('\n')
        .map(line => JSON.parse(line).data as string).join('');
      expect(Buffer.from(received)).toEqual(Buffer.from(payload + '\x13'));
      expect(received).not.toContain('^S');
      expect(received).not.toContain('\x1b[200~');
    } finally {
      try { run(['kill-server']); } catch { /* private server already exited */ }
      rmSync(socketRoot, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  }, 15_000);
});
