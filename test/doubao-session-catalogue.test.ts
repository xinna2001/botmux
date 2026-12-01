import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listDoubaoSessions } from '../src/services/doubao-session-catalogue.js';

let root: string, bin: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doubao-catalogue-test-'));
  bin = join(root, 'catalogue.cjs');
  writeFileSync(bin, `#!${process.execPath}\nconst fs = require('node:fs');
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(['--list', '--all', '--json']) || !fs.fstatSync(0).isFile()) process.exit(2);
process.stdout.write(fs.readFileSync(process.env.CATALOGUE_FIXTURE));\n`);
  chmodSync(bin, 0o700);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const sid = '38451111111111111';
function read(value: unknown) {
  const fixture = join(root, 'fixture.json'); writeFileSync(fixture, JSON.stringify(value));
  return listDoubaoSessions(bin, { cwd: root, env: { ...process.env, CATALOGUE_FIXTURE: fixture } });
}
describe('complete read-only Doubao session catalogue', () => {
  it('returns only discovery addresses from a complete native catalogue', async () => {
    expect(await read({ is_error: false, result: { count: 1, sessions: [{ session_id: sid, cwd: root, title: 'private ignored' }] } }))
      .toEqual([{ sid, cwd: root }]);
  });
  it.each([
    { count: 2, sessions: [{ session_id: sid }] },
    { next_cursor: 'more', sessions: [{ session_id: sid }] },
    { sessions: [{ session_id: sid }, { session_id: sid }] },
    { sessions: [{ session_id: sid, cwd: 42 }] },
    { sessions: [{ session_id: '../unsafe' }] },
  ])('rejects incomplete or invalid catalogue %#', async result => {
    await expect(read({ is_error: false, result })).rejects.toThrow('doubao_catalogue_unavailable');
  });
});
