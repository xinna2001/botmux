import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, renameSync, realpathSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { bindDoubaoCaptureProof, doubaoCaptureSources, persistDoubaoCaptureProof, readDoubaoCaptureProof,
  doubaoCapturedFrontier, doubaoCapturedAnswer, markDoubaoCaptureWritten, type DoubaoCaptureOwner } from '../src/services/doubao-capture-proof.js';
import { parseDoubaoExportFile } from '../src/services/doubao-export-json.js';

const identity = vi.hoisted(() => ({ start: 'synthetic-process-start' }));
vi.mock('../src/utils/process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/process-identity.js')>(),
  readDurableProcessIdentity: () => identity.start,
}));
let root: string;
let current: boolean;
let owner: DoubaoCaptureOwner;
const sid = '38459999999999999';
const capture = '0123456789abcdef0123456789abcdef';
const query = 'synthetic complete input\n\n<botmux_routing>\nbotmux_input_id: ' + capture + '\n</botmux_routing>';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'doubao-capture-proof-')); current = true;
  identity.start = 'synthetic-process-start';
  owner = { dataDir: root, sessionId: 'synthetic-session', generation: 'generation-1',
    pid: 100, procStart: identity.start, current: () => current };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function native() {
  const sessions = join(root, '.sessions');
  const system = join(sessions, sid, 'agents', 'main', 'system'); mkdirSync(system, { recursive: true });
  writeFileSync(join(system, 'assignment.md'), '');
  const path = join(system, 'trajectory.jsonl'); writeFileSync(path, '{"role":"assistant","tool_calls":[{}]}\n');
  return { sessions, path };
}
function exportRows(rows: Array<{ query: string; response: string }>, sha: string) {
  const file = join(root, 'export.json'); writeFileSync(file, JSON.stringify(rows));
  return parseDoubaoExportFile(file, 0, sha);
}
async function bindUntilDone(path: string, roots: string[], read: (sid: string, sha: string) => Promise<unknown>) {
  for (let n = 0; n < 8; n++) {
    const bound = await bindDoubaoCaptureProof(path, owner, 'turn-1', 1, roots, undefined, read);
    if (bound?.native) return bound;
  }
  return undefined;
}
function prepare() {
  const path = persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, []);
  markDoubaoCaptureWritten(path, owner, 'turn-1', 1); return path;
}

describe('durable Doubao captured input ownership', () => {
  it('validates every catalogue history after its last refresh even across bounded batches', async () => {
    owner.workingDir = root; const proof = prepare(); let exportsSinceCatalogue = 0;
    const sessions = Array.from({ length: 9 }, (_, n) => ({ sid: sid + String(n), cwd: root }));
    const catalogue = async () => { exportsSinceCatalogue = 0; return sessions; };
    const read = async (source: string, sha: string) => {
      exportsSinceCatalogue++;
      return exportRows([{ query: source === sessions.at(-1)!.sid ? query : 'negative ' + source, response: 'owned' }], sha);
    };
    let bound;
    for (let n = 0; n < 10 && !bound; n++) bound = await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [], undefined, read, catalogue);
    expect(bound?.native?.sid).toBe(sessions.at(-1)!.sid);
    expect(exportsSinceCatalogue).toBe(sessions.length);
  });
  it('revalidates prior negative export history after the final catalogue await', async () => {
    owner.workingDir = root; const proof = prepare(); let catalogueCalls = 0, duplicated = false;
    const catalogue = async () => {
      if (++catalogueCalls === 3) { await Promise.resolve(); duplicated = true; }
      return [{ sid, cwd: root }, { sid: sid + '1', cwd: root }];
    };
    const read = async (source: string, sha: string) => exportRows([
      { query: source === sid && !duplicated ? 'initial negative' : query, response: 'must not publish' }], sha);
    for (let n = 0; n < 4; n++) expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [], undefined, read, catalogue)).toBeUndefined();
    expect(duplicated).toBe(true);
    expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 1)?.native).toBeUndefined();
  });
  it('binds an exact catalogue-only query without creating any native file', async () => {
    owner.workingDir = root;
    const proof = prepare();
    const catalogue = async () => [{ sid, cwd: root }];
    const read = async (_: string, sha: string) => exportRows([{ query, response: 'catalogue answer' }], sha);
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [], undefined, read, catalogue)).toBeUndefined();
    const bound = await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [], undefined, read, catalogue);
    expect(bound?.native?.catalogueCwd).toBe(realpathSync(root));
    expect(() => statSync(bound!.native!.path)).toThrow();
    const frontier = doubaoCapturedFrontier(proof, owner, 'turn-1', 1, bound!.native!.path)!;
    expect(doubaoCapturedAnswer(frontier, exportRows([{ query, response: 'catalogue answer' }], bound!.querySha256)))
      .toBe('catalogue answer');
  });
  it.each(['other-cwd', 'wrong-query', 'duplicate', 'catalogue-change', 'stop', 'workspace-replaced'] as const)
    ('rejects catalogue ownership after %s', async action => {
      const workspace = join(root, 'workspace'); mkdirSync(workspace); owner.workingDir = workspace;
      const proof = prepare(); let round = 0;
      const catalogue = async () => {
        round++;
        if (action === 'stop') current = false;
        if (action === 'workspace-replaced' && round === 1) { renameSync(workspace, workspace + '-old'); mkdirSync(workspace); }
        return [{ sid, cwd: action === 'other-cwd' ? root : workspace },
          ...(action === 'duplicate' || action === 'catalogue-change' && round > 1 ? [{ sid: sid + '1', cwd: workspace }] : [])];
      };
      const read = vi.fn(async (_: string, sha: string) => exportRows([
        { query: action === 'wrong-query' ? query + 'changed' : query, response: 'must not publish' }], sha));
      for (let n = 0; n < 4; n++) expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [], undefined, read, catalogue)).toBeUndefined();
      expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 1)?.native).toBeUndefined();
      if (['other-cwd', 'stop', 'workspace-replaced'].includes(action)) expect(read).not.toHaveBeenCalled();
    });
  it('recovers an empty-assignment answer only after the pre-write capture and complete query bind its native session', async () => {
    const source = native(), proof = prepare();
    expect(JSON.parse(readFileSync(proof, 'utf8'))).toMatchObject({ turnId: 'turn-1', dispatchAttempt: 1, captureId: capture });
    const bound = await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'exact answer' }], sha));
    expect(bound?.native?.sid).toBe(sid);
    const frontier = doubaoCapturedFrontier(proof, owner, 'turn-1', 1, source.path)!;
    expect(doubaoCapturedAnswer(frontier, exportRows([{ query, response: 'exact answer' }], bound!.querySha256))).toBe('exact answer');
  });
  it('keeps a proved occurrence readable after a different successor query is appended', async () => {
    const source = native(), proof = prepare();
    await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: '' }], sha));
    const frontier = doubaoCapturedFrontier(proof, owner, 'turn-1', 1, source.path)!;
    const snapshot = exportRows([{ query, response: 'owned' }, { query: 'successor', response: 'other' }],
      createHash('sha256').update(query).digest('hex'));
    expect(doubaoCapturedAnswer(frontier, snapshot)).toBe('owned');
  });
  it('rejects duplicate complete queries instead of choosing their last answer', async () => {
    const source = native(), proof = prepare();
    expect(await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'first' }, { query, response: 'last' }], sha))).toBeUndefined();
  });
  it('rejects a wrong full input even when it carries the right capture id', async () => {
    const source = native(), proof = prepare();
    expect(await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query: query + 'changed', response: 'wrong' }], sha))).toBeUndefined();
  });
  it('rejects a pre-existing unbound session from the pre-launch inventory', async () => {
    const source = native();
    const proof = persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, doubaoCaptureSources([source.sessions]));
    markDoubaoCaptureWritten(proof, owner, 'turn-1', 1);
    const read = vi.fn();
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
  it('binds a surviving unbound session only through a complete new user row beyond its pre-write frontier', async () => {
    const source = native();
    const proof = persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, doubaoCaptureSources([source.sessions]));
    appendFileSync(source.path, JSON.stringify({ role: 'user', content: query }) + '\n');
    expect((await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'new owned reply' }], sha)))?.native?.sid).toBe(sid);
  });
  it.each(['stop', 'pid-reuse', 'generation'] as const)('rejects an in-flight export after %s changes ownership', async action => {
    const source = native(), proof = prepare();
    const result = await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, async (_, sha) => {
      const snapshot = exportRows([{ query, response: 'stale' }], sha);
      if (action === 'stop') current = false;
      if (action === 'pid-reuse') identity.start = 'replacement-process';
      if (action === 'generation') owner.generation = 'replacement-generation';
      return snapshot;
    });
    expect(result).toBeUndefined();
  });
  it('does not reuse a proof for another turn or dispatch attempt', () => {
    const proof = prepare();
    expect(readDoubaoCaptureProof(proof, owner, 'turn-2', 1)).toBeUndefined();
    expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 2)).toBeUndefined();
  });
  it('rejects a native source inode replaced after binding', async () => {
    const source = native(), proof = prepare();
    await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'answer' }], sha));
    renameSync(source.path, source.path + '.old'); writeFileSync(source.path, 'replacement');
    expect(doubaoCapturedFrontier(proof, owner, 'turn-1', 1, source.path)).toBeUndefined();
    expect(await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'replacement answer' }], sha))).toBeUndefined();
    expect(doubaoCapturedFrontier(proof, owner, 'turn-1', 1, source.path)).toBeUndefined();
  });
  it('does not reinterpret a pre-write log as fresh when two agents become one', async () => {
    const source = native();
    writeFileSync(source.path, JSON.stringify({ role: 'user', content: query }) + '\n');
    const second = join(source.sessions, sid, 'agents', 'second', 'system'); mkdirSync(second, { recursive: true });
    const secondLog = join(second, 'trajectory.jsonl'); writeFileSync(secondLog, '');
    const proof = persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, doubaoCaptureSources([source.sessions]));
    rmSync(secondLog);
    const read = vi.fn(async (_, sha) => exportRows([{ query, response: 'old history' }], sha));
    expect(await bindUntilDone(proof, [source.sessions], read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
  it('requires a matching live process before recording any proof', () => {
    identity.start = 'replacement'; expect(prepare).toThrow('doubao_capture_owner_unavailable');
  });
  it('binds a native session directory with no assignment or trajectory files without fabricating logs', async () => {
    const sessions = join(root, '.sessions');
    const directory = join(sessions, sid); mkdirSync(join(directory, 'agents', 'main', 'system'), { recursive: true });
    const proof = prepare();
    const bound = await bindUntilDone(proof, [sessions], async (_, sha) => exportRows([{ query, response: 'log-free reply' }], sha));
    expect(bound?.native?.sid).toBe(sid);
    expect(bound?.native?.directory).toBe(realpathSync(directory));
    expect(() => statSync(bound!.native!.path)).toThrow();
    const frontier = doubaoCapturedFrontier(proof, owner, 'turn-1', 1, bound!.native!.path)!;
    expect(doubaoCapturedAnswer(frontier, exportRows([{ query, response: 'log-free reply' }], bound!.querySha256)))
      .toBe('log-free reply');
  });
  it('recovers a unique native query even if the post-write diagnostic was not saved', async () => {
    const source = native();
    const proof = persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, []);
    expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 1)?.written).toBeUndefined();
    const bound = await bindUntilDone(proof, [source.sessions],
      async (_, sha) => exportRows([{ query, response: 'already accepted' }], sha));
    expect(bound?.native?.sid).toBe(sid);
  });
  it('does not send a second preparation under the same immutable turn and attempt', () => {
    prepare();
    expect(() => persistDoubaoCaptureProof(owner, 'turn-1', 1, query, capture, []))
      .toThrow('doubao_capture_attempt_already_prepared');
  });
  it('does not let an older asynchronous binding overwrite a newer committed binding', async () => {
    const source = native(), proof = prepare();
    let finish: ((value: unknown) => void) | undefined;
    const delayed = bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined,
      async () => new Promise(resolve => { finish = resolve; }));
    await Promise.resolve();
    const snapshot = exportRows([{ query, response: 'current' }], createHash('sha256').update(query).digest('hex'));
    const current = JSON.parse(readFileSync(proof, 'utf8'));
    const sourcePath = realpathSync(source.path); const sourceStat = statSync(sourcePath);
    current.native = { sid, path: sourcePath, dev: sourceStat.dev, ino: sourceStat.ino, index: snapshot.targetIndex,
      queryCount: snapshot.queryCount, prefixHash: snapshot.targetQueryPrefixHash, targetHash: snapshot.targetQueryHash };
    // Simulate a second worker's committed record while this worker awaits IO.
    writeFileSync(proof, JSON.stringify(current));
    finish!(exportRows([{ query, response: 'old callback' }], createHash('sha256').update(query).digest('hex')));
    expect(await delayed).toBeUndefined();
    expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 1)?.native).toEqual(current.native);
  });
  it('does not let a parallel caller mutate the same candidate-round cursor', async () => {
    const source = native(), proof = prepare();
    let finish: ((value: unknown) => void) | undefined;
    const first = bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined,
      async (_, sha) => finish ? exportRows([{ query, response: 'owned' }], sha)
        : new Promise(resolve => { finish = resolve; }));
    const secondRead = vi.fn();
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, secondRead)).toBeUndefined();
    expect(secondRead).not.toHaveBeenCalled();
    finish!(exportRows([{ query, response: 'owned' }], createHash('sha256').update(query).digest('hex')));
    await first;
    expect((await bindUntilDone(proof, [source.sessions], async (_, sha) => exportRows([{ query, response: 'owned' }], sha)))?.native?.sid).toBe(sid);
  });
  it('scans more than eight candidate sessions in bounded rounds before choosing the unique query', async () => {
    const source = native(), proof = prepare();
    for (let n = 0; n < 8; n++) {
      const system = join(source.sessions, String(38450000000000000n + BigInt(n)), 'agents', 'main', 'system');
      mkdirSync(system, { recursive: true }); writeFileSync(join(system, 'trajectory.jsonl'), '');
    }
    let calls = 0;
    const read = async (candidate: string, sha: string) => {
      calls++; return exportRows(candidate === sid ? [{ query, response: 'unique' }]
        : [{ query: 'unrelated', response: 'other' }], sha);
    };
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, read)).toBeUndefined();
    expect(calls).toBe(8);
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, read)).toBeUndefined();
    const bound = await bindUntilDone(proof, [source.sessions], read);
    expect(bound?.native?.sid).toBe(sid); expect(calls).toBe(18);
  });
  it.each([false, true])('revalidates an earlier negative that gains the query (trajectory grows=%s)', async growLog => {
    const source = native(), proof = prepare();
    const firstSid = String(38450000000000000n);
    let firstPath = '';
    for (let n = 0; n < 8; n++) {
      const system = join(source.sessions, String(38450000000000000n + BigInt(n)), 'agents', 'main', 'system');
      mkdirSync(system, { recursive: true }); writeFileSync(join(system, 'trajectory.jsonl'), '');
      if (n === 0) firstPath = join(system, 'trajectory.jsonl');
    }
    let changed = false;
    const read = async (candidate: string, sha: string) => exportRows(
      candidate === sid || changed && candidate === firstSid ? [{ query, response: 'duplicate' }]
        : [{ query: 'unrelated', response: '' }], sha);
    expect(await bindDoubaoCaptureProof(proof, owner, 'turn-1', 1, [source.sessions], undefined, read)).toBeUndefined();
    changed = true;
    if (growLog) appendFileSync(firstPath, JSON.stringify({ role: 'user', content: query }) + '\n');
    expect(await bindUntilDone(proof, [source.sessions], read)).toBeUndefined();
    expect(readDoubaoCaptureProof(proof, owner, 'turn-1', 1)?.native).toBeUndefined();
  });
});
