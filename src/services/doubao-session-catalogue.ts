import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export interface DoubaoCatalogueSession { sid: string; cwd?: string }

/** --all is required: a truncated recent list cannot exclude ambiguity. The
 * catalogue is only a discovery hint; ownership still requires the complete
 * exact query, fresh private capture and live pre-write process proof. */
export function listDoubaoSessions(bin: string, options: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<DoubaoCatalogueSession[]> {
  return new Promise((resolve, reject) => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-doubao-catalogue-'));
    const output = join(directory, 'sessions.json');
    const inputFd = openSync(join(directory, 'stdin'), 'wx+', 0o600);
    const outputFd = openSync(output, 'wx', 0o600);
    let child: ReturnType<typeof spawn>;
    let done = false, stderrBytes = 0;
    const finish = (value?: DoubaoCatalogueSession[]) => {
      if (done) return;
      done = true; clearTimeout(timer); clearInterval(monitor);
      try { rmSync(directory, { recursive: true, force: true }); } catch { }
      if (value) resolve(value); else reject(new Error('doubao_catalogue_unavailable'));
    };
    const abort = () => {
      if (done) return;
      try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { }
      finish();
    };
    const timer = setTimeout(abort, 8_000);
    const monitor = setInterval(() => { try { if (statSync(output).size > 2 * 1024 * 1024) abort(); } catch { abort(); } }, 100);
    try {
      child = spawn(bin, ['--list', '--all', '--json'], { ...options, detached: process.platform !== 'win32',
        stdio: [inputFd, outputFd, 'pipe'], windowsHide: true });
    } catch { finish(); closeSync(inputFd); closeSync(outputFd); return; }
    closeSync(inputFd); closeSync(outputFd);
    child.stderr?.on('data', bytes => { stderrBytes += bytes.length; if (stderrBytes > 1024 * 1024) abort(); });
    child.once('error', abort);
    child.once('close', (code, signal) => {
      if (done) return;
      if (code !== 0 || signal) { finish(); return; }
      try {
        if (statSync(output).size > 2 * 1024 * 1024) { finish(); return; }
        const value = JSON.parse(readFileSync(output, 'utf8'));
        const rows = value?.result?.sessions;
        if (value?.is_error || !Array.isArray(rows) || rows.length > 10_000 || value.result.next_cursor
          || value.result.count !== undefined && value.result.count !== rows.length) { finish(); return; }
        const seen = new Set<string>();
        const sessions = rows.map((row: any) => {
          const sid = String(row.session_id);
          if (!/^\d{10,24}$/.test(sid) || seen.has(sid) || row.cwd !== undefined && typeof row.cwd !== 'string') throw new Error();
          seen.add(sid); return { sid, ...(row.cwd ? { cwd: row.cwd } : {}) };
        });
        finish(sessions);
      } catch { finish(); }
    });
  });
}
