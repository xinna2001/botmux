import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { readDurableProcessIdentity } from '../utils/process-identity.js';
import { wholeInputHash } from './codex-bridge-queue.js';
import type { DoubaoExportFrontier } from './doubao-transcript.js';
import { isDoubaoExportSnapshot, type DoubaoExportSnapshot } from './doubao-export-json.js';
import { readJsonlWindow } from './jsonl-cursor.js';
import type { DoubaoCatalogueSession } from './doubao-session-catalogue.js';

export interface DoubaoCaptureOwner {
  dataDir: string; sessionId: string; generation: string; pid: number; procStart: string;
  current: () => boolean;
  workingDir?: string;
  /** Set only by a worker restoring the exact still-live marker on the same PID. */
  allowGenerationRecovery?: true;
}
export interface DoubaoCaptureProof {
  version: 1; sessionId: string; turnId: string; dispatchAttempt?: number;
  generation: string; pid: number; procStart: string; captureId: string;
  querySha256: string; inputHash: string; createdAt: number;
  baseline: string[];
  workingDir?: string;
  workingDirStamp?: { dev: number; ino: number };
  sourceOffsets?: Record<string, { path?: string; size: number; dev: number; ino: number; absent?: true;
    logs?: Array<{ path: string; size: number; dev: number; ino: number }> }>;
  written?: true;
  /** Returned from a verified export in memory only; never serialized. */
  capturedQuery?: string;
  native?: { sid: string; path: string; directory?: string; catalogueCwd?: string; logStamp?: { path: string; dev: number; ino: number };
    dev: number; ino: number; index: number;
    queryCount: number; prefixHash: string; targetHash: string };
}
export interface DoubaoNativeSource { sid: string; path: string; directory: string; catalogueCwd?: string; trajectory?: string; trajectories?: string[] }
const captureRounds = new Map<string, { revision: string; signature: string; next: number; phase: 'collect' | 'validate';
  observations: Array<{ count: number; rawHash: string }>; matches: DoubaoNativeSource[];
  selected?: DoubaoExportSnapshot; catalogueValidated?: true; catalogueSnapshot?: DoubaoCatalogueSession[] }>();
const captureFlights = new Set<string>();

/** Inventory is taken before a fresh CLI launch, never inferred from its answer. */
export function doubaoCaptureSources(roots: readonly string[]): DoubaoNativeSource[] {
  const sources: DoubaoNativeSource[] = [];
  for (const root of roots) {
    let ids: string[];
    try { ids = readdirSync(root); } catch (error: any) {
      if (error?.code === 'ENOENT') continue;
      throw new Error('doubao_capture_inventory_unavailable');
    }
    const canonicalRoot = realpathSync(root);
    for (const sid of ids) {
      if (!/^\d{10,24}$/.test(sid)) continue;
      const rawDirectory = join(root, sid);
      if (!lstatSync(rawDirectory).isDirectory()) continue;
      const directory = realpathSync(rawDirectory);
      if (!directory.startsWith(canonicalRoot + '/') || statSync(directory).uid !== process.getuid?.()) continue;
      const agents = join(root, sid, 'agents');
      let names: string[];
      try { names = readdirSync(agents); } catch { names = []; }
      const paths = names.map(agent => join(agents, agent, 'system', 'trajectory.jsonl'))
        .filter(path => { try { return lstatSync(path).isFile(); } catch { return false; } });
      const trajectories = paths.map(path => realpathSync(path));
      const trajectory = trajectories.length === 1 ? trajectories[0] : undefined;
      if (trajectories.some(path => !path.startsWith(directory + '/') || statSync(path).uid !== process.getuid?.())) {
        throw new Error('doubao_capture_inventory_unavailable');
      }
      // A tool-less native session has a real SID directory but no logs.
      // This is an explicit export observation address, never a fabricated log.
      const path = trajectory ?? join(directory, '.botmux-export-source.jsonl');
      sources.push({ sid, path, directory, trajectories, ...(trajectory ? { trajectory } : {}) });
    }
  }
  if (sources.length > 10_000) throw new Error('doubao_capture_inventory_unavailable');
  return sources;
}

export function doubaoCaptureProofPath(dataDir: string, sessionId: string, turnId: string, attempt?: number): string {
  const key = createHash('sha256').update(JSON.stringify([sessionId, turnId, attempt ?? null])).digest('hex');
  return join(dataDir, 'doubao-capture-proofs', key + '.json');
}
export function persistDoubaoCaptureProof(owner: DoubaoCaptureOwner, turnId: string, attempt: number | undefined,
  query: string, captureId: string, baseline: readonly DoubaoNativeSource[]): string {
  if (!owner.current() || readDurableProcessIdentity(owner.pid) !== owner.procStart
    || !/^[a-f0-9]{32}$/.test(captureId) || !turnId) throw new Error('doubao_capture_owner_unavailable');
  const path = doubaoCaptureProofPath(owner.dataDir, owner.sessionId, turnId, attempt);
  const proof: DoubaoCaptureProof = { version: 1, sessionId: owner.sessionId, turnId,
    ...(attempt !== undefined ? { dispatchAttempt: attempt } : {}), generation: owner.generation,
    pid: owner.pid, procStart: owner.procStart, captureId,
    querySha256: createHash('sha256').update(query).digest('hex'), inputHash: wholeInputHash(query),
    createdAt: Date.now(), baseline: baseline.map(source => source.directory),
    ...(owner.workingDir ? { workingDir: realpathSync(owner.workingDir) } : {}) };
  proof.sourceOffsets = Object.fromEntries(baseline.flatMap(source => {
    try {
      const stat = statSync(source.directory);
      const logs = (source.trajectories ?? (source.trajectory ? [source.trajectory] : [])).map(path => {
        const log = statSync(path); return { path, size: log.size, dev: log.dev, ino: log.ino };
      });
      return [[source.directory, { ...(logs.length === 0 ? { absent: true as const } : {}),
        size: 0, dev: stat.dev, ino: stat.ino, logs }]];
    }
    catch { return []; }
  }));
  if (proof.workingDir) { const stat = statSync(proof.workingDir); proof.workingDirStamp = { dev: stat.dev, ino: stat.ino }; }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  withFileLockSync(path, () => {
    try {
      const previous = JSON.parse(readFileSync(path, 'utf8')) as DoubaoCaptureProof;
      if (previous.version === 1) throw new Error('doubao_capture_attempt_already_prepared');
    } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
    atomicWriteFileSync(path, JSON.stringify(proof), { mode: 0o600, durable: true, followTargetSymlink: false });
  }, { maxWaitMs: 100 });
  if (!owner.current() || readDurableProcessIdentity(owner.pid) !== owner.procStart) throw new Error('doubao_capture_owner_changed');
  return path;
}

function hasFreshCapturedUser(source: DoubaoNativeSource, proof: DoubaoCaptureProof): boolean {
  const before = proof.sourceOffsets?.[source.directory]; if (!before || !source.trajectory) return false;
  try {
    const directory = statSync(source.directory);
    if (directory.dev !== before.dev || directory.ino !== before.ino) return false;
    const stat = statSync(source.trajectory);
    const prior = before.logs?.find(log => log.path === source.trajectory);
    if (prior && (stat.dev !== prior.dev || stat.ino !== prior.ino)) return false;
    const offset = prior?.size ?? 0;
    if (stat.size <= offset || stat.size - offset > 16 * 1024 * 1024) return false;
    const window = readJsonlWindow(source.trajectory, offset, stat.size);
    return window.completeText.split('\n').some(line => {
      try {
        const row = JSON.parse(line);
        return row.role === 'user' && typeof row.content === 'string'
          && createHash('sha256').update(row.content).digest('hex') === proof.querySha256;
      } catch { return false; }
    });
  } catch { return false; }
}
export function readDoubaoCaptureProof(path: string, owner: DoubaoCaptureOwner,
  turnId: string, attempt?: number): DoubaoCaptureProof | undefined {
  if (!owner.current() || readDurableProcessIdentity(owner.pid) !== owner.procStart) return;
  try {
    if (!lstatSync(path).isFile() || statSync(path).size > 2 * 1024 * 1024) return;
    const p = JSON.parse(readFileSync(path, 'utf8')) as DoubaoCaptureProof;
    if (p.version !== 1 || p.sessionId !== owner.sessionId || p.turnId !== turnId || p.dispatchAttempt !== attempt
      || p.pid !== owner.pid || p.procStart !== owner.procStart
      || p.generation !== owner.generation && owner.allowGenerationRecovery !== true
      || !/^[a-f0-9]{32}$/.test(p.captureId)
      || !/^[a-f0-9]{64}$/.test(p.querySha256) || !/^[a-f0-9]{64}$/.test(p.inputHash)
      || !Array.isArray(p.baseline) || !Number.isFinite(p.createdAt)
      || p.workingDir !== undefined && (!owner.workingDir || p.workingDir !== realpathSync(owner.workingDir))) return;
    if (p.native && (!/^\d{10,24}$/.test(p.native.sid) || typeof p.native.path !== 'string'
      || !Number.isSafeInteger(p.native.index) || p.native.index < 0
      || !Number.isSafeInteger(p.native.queryCount) || p.native.queryCount <= p.native.index
      || !/^[a-f0-9]{64}$/.test(p.native.prefixHash) || p.native.targetHash !== p.inputHash
      || p.native.catalogueCwd !== undefined && (p.native.catalogueCwd !== p.workingDir
        || p.native.directory !== p.workingDir || p.native.logStamp !== undefined))) return;
    if (p.workingDir) {
      const stat = statSync(p.workingDir);
      if (!p.workingDirStamp || stat.dev !== p.workingDirStamp.dev || stat.ino !== p.workingDirStamp.ino) return;
    }
    return p;
  } catch { return; }
}

export function markDoubaoCaptureWritten(path: string, owner: DoubaoCaptureOwner, turnId: string, attempt?: number, captureId?: string): void {
  withFileLockSync(path, () => {
    const proof = readDoubaoCaptureProof(path, owner, turnId, attempt);
    if (!proof || captureId !== undefined && proof.captureId !== captureId) throw new Error('doubao_capture_owner_changed');
    proof.written = true;
    atomicWriteFileSync(path, JSON.stringify(proof), { mode: 0o600, durable: true, followTargetSymlink: false });
  }, { maxWaitMs: 100 });
}

export async function bindDoubaoCaptureProof(path: string, owner: DoubaoCaptureOwner, turnId: string,
  attempt: number | undefined, roots: readonly string[], expectedSid: string | undefined,
  readExport: (sid: string, querySha256: string) => Promise<unknown>,
  readCatalogue?: () => Promise<DoubaoCatalogueSession[]>): Promise<DoubaoCaptureProof | undefined> {
  if (captureFlights.has(path)) return;
  captureFlights.add(path);
  try { return await bindDoubaoCaptureProofRound(path, owner, turnId, attempt, roots, expectedSid, readExport, readCatalogue); }
  finally { captureFlights.delete(path); }
}

async function bindDoubaoCaptureProofRound(path: string, owner: DoubaoCaptureOwner, turnId: string,
  attempt: number | undefined, roots: readonly string[], expectedSid: string | undefined,
  readExport: (sid: string, querySha256: string) => Promise<unknown>,
  readCatalogue?: () => Promise<DoubaoCatalogueSession[]>): Promise<DoubaoCaptureProof | undefined> {
  const proof = readDoubaoCaptureProof(path, owner, turnId, attempt);
  if (!proof) return;
  const revision = createHash('sha256').update(JSON.stringify(proof)).digest('hex');
  const unchanged = () => {
    const current = readDoubaoCaptureProof(path, owner, turnId, attempt);
    return current && createHash('sha256').update(JSON.stringify(current)).digest('hex') === revision;
  };
  let catalogueSnapshot: DoubaoCatalogueSession[] = [];
  const inventoryFromSnapshot = () => {
    const inventory = doubaoCaptureSources(roots);
    if (readCatalogue && proof.workingDir) {
      for (const session of catalogueSnapshot) {
        let cwd: string;
        try { if (!session.cwd) continue; cwd = realpathSync(session.cwd); } catch { continue; }
        if (cwd !== proof.workingDir || inventory.some(source => source.sid === session.sid)) continue;
        // This address belongs to our private observer, not to a fabricated
        // native log/directory. The catalogue source is identified by SID and
        // canonical workspace; the workspace inode is fenced below.
        inventory.push({ sid: session.sid, directory: cwd, catalogueCwd: cwd,
          path: path + '.native-export-' + createHash('sha256').update(session.sid).digest('hex') + '.jsonl' });
      }
    }
    return inventory;
  };
  const inventoryForRound = async () => {
    if (readCatalogue && proof.workingDir) catalogueSnapshot = await readCatalogue();
    return unchanged() ? inventoryFromSnapshot() : [];
  };
  const eligible = (inventory: DoubaoNativeSource[]) => inventory.filter(source => source.catalogueCwd !== undefined
    || source.sid === expectedSid || !proof.baseline.includes(source.directory) || hasFreshCapturedUser(source, proof))
    .sort((a, b) => a.directory.localeCompare(b.directory) || a.sid.localeCompare(b.sid));
  const previousRound = captureRounds.get(path);
  const frozenCatalogue = previousRound?.revision === revision && previousRound.phase === 'validate'
    && previousRound.catalogueValidated === true;
  if (frozenCatalogue) catalogueSnapshot = previousRound.catalogueSnapshot ?? [];
  // A multi-batch RAW validation pass freezes its catalogue once. Refreshing
  // between batches would reopen the same late-negative window for early rows.
  const inventory = frozenCatalogue ? inventoryFromSnapshot() : await inventoryForRound();
  if (!unchanged()) return;
  const candidates = eligible(inventory);
  if (process.env.RIHO_CAPTURE_DIAGNOSTICS === '1') console.log(`[capture-discovery] total=${inventory.length} eligible=${candidates.length} flight=true`);
  if (candidates.length === 0) return;
  const signature = revision + JSON.stringify(candidates);
  let round = captureRounds.get(path);
  if (!round || round.signature !== signature) {
    if (captureRounds.size >= 64) captureRounds.clear();
    round = { revision, signature, next: 0, phase: 'collect', observations: [], matches: [] }; captureRounds.set(path, round);
  }
  // Every asynchronous catalogue refresh must finish BEFORE the complete RAW
  // history validation. Awaiting it after validation would let a prior negative
  // gain the captured query while the unchanged SID/cwd list still passes.
  if (round.phase === 'validate' && !round.catalogueValidated) {
    const refreshed = eligible(await inventoryForRound());
    if (!unchanged() || JSON.stringify(refreshed) !== JSON.stringify(candidates)) { captureRounds.delete(path); return; }
    round.catalogueValidated = true;
    round.catalogueSnapshot = catalogueSnapshot;
  }
  const isMatch = (snapshot: unknown): snapshot is DoubaoExportSnapshot => isDoubaoExportSnapshot(snapshot)
    && snapshot.targetMatches === 1 && snapshot.targetIndex !== undefined
    && snapshot.targetQueryHash === proof.inputHash && !!snapshot.targetQueryPrefixHash
    && typeof snapshot.targetQuery === 'string'
    && createHash('sha256').update(snapshot.targetQuery).digest('hex') === proof.querySha256
    && snapshot.targetQuery.endsWith('\n\n<botmux_routing>\nbotmux_input_id: ' + proof.captureId + '\n</botmux_routing>');
  const stop = Math.min(round.next + 8, candidates.length);
  while (round.next < stop) {
    const source = candidates[round.next]!;
    const snapshot = await readExport(source.sid, proof.querySha256);
    if (!unchanged()) { captureRounds.delete(path); return; }
    if (!isDoubaoExportSnapshot(snapshot) || !snapshot.rawQueryHistoryHash
      || !/^[a-f0-9]{64}$/.test(snapshot.rawQueryHistoryHash)) { captureRounds.delete(path); return; }
    if ((snapshot.targetMatches ?? 0) > 1) { captureRounds.delete(path); return; }
    if (round.phase === 'collect') {
      round.observations.push({ count: snapshot.queryCount, rawHash: snapshot.rawQueryHistoryHash });
      if (isMatch(snapshot)) round.matches.push(source);
    } else {
      const before = round.observations[round.next];
      // Export-only sources can change without touching trajectory. Re-read
      // EVERY source's complete raw query history, including prior negatives.
      if (!before || before.count !== snapshot.queryCount || before.rawHash !== snapshot.rawQueryHistoryHash) {
        captureRounds.delete(path); return;
      }
      if (isMatch(snapshot)) round.selected = snapshot;
    }
    round.next++;
    if (round.matches.length > 1) { captureRounds.delete(path); return; }
  }
  if (round.next < candidates.length) return;
  if (round.phase === 'collect' && round.matches.length === 1) {
    round.phase = 'validate'; round.next = 0; return;
  }
  captureRounds.delete(path);
  if (round.matches.length !== 1 || !unchanged()) return;
  const source = round.matches[0]!;
  const snapshot = round.selected;
  if (!isMatch(snapshot) || !unchanged()) return;
  // No IO await may follow the final RAW history observation. Local source
  // identities are rechecked synchronously against the catalogue just verified.
  const currentCandidates = eligible(inventoryFromSnapshot());
  if (!unchanged()) return;
  if (JSON.stringify(currentCandidates) !== JSON.stringify(candidates)) return;
  const stat = statSync(source.directory);
  if (proof.native?.logStamp) {
    const priorLog = statSync(proof.native.logStamp.path);
    if (priorLog.dev !== proof.native.logStamp.dev || priorLog.ino !== proof.native.logStamp.ino) return;
  }
  if (proof.native && (proof.native.sid !== source.sid || proof.native.directory !== source.directory
    || proof.native.index !== snapshot.targetIndex || proof.native.prefixHash !== snapshot.targetQueryPrefixHash
    || proof.native.catalogueCwd !== source.catalogueCwd
    || proof.native.dev !== stat.dev || proof.native.ino !== stat.ino)) return;
  const logStat = source.trajectory ? statSync(source.trajectory) : undefined;
  proof.native = { sid: source.sid, path: proof.native?.path ?? source.path, directory: source.directory, dev: stat.dev, ino: stat.ino,
    ...(source.catalogueCwd ? { catalogueCwd: source.catalogueCwd } : {}),
    ...(proof.native?.logStamp ? { logStamp: proof.native.logStamp }
      : source.trajectory && logStat ? { logStamp: { path: source.trajectory, dev: logStat.dev, ino: logStat.ino } } : {}),
    index: snapshot.targetIndex!, queryCount: snapshot.queryCount, prefixHash: snapshot.targetQueryPrefixHash!,
    targetHash: snapshot.targetQueryHash! };
  return withFileLockSync(path, () => {
    if (!unchanged()) return;
    proof.generation = owner.generation;
    atomicWriteFileSync(path, JSON.stringify(proof), { mode: 0o600, durable: true, followTargetSymlink: false });
    const bound = readDoubaoCaptureProof(path, owner, turnId, attempt);
    return bound ? { ...bound, capturedQuery: snapshot.targetQuery } : undefined;
  }, { maxWaitMs: 100 });
}

export function doubaoCapturedFrontier(path: string, owner: DoubaoCaptureOwner, turnId: string,
  attempt: number | undefined, nativePath: string): DoubaoExportFrontier | undefined {
  const proof = readDoubaoCaptureProof(path, owner, turnId, attempt); const native = proof?.native;
  if (!proof || !native) return;
  try {
    if (native.path !== nativePath && native.path !== realpathSync(nativePath)) return;
    const stat = statSync(native.directory ?? native.path);
    if (stat.dev !== native.dev || stat.ino !== native.ino) return;
    if (native.logStamp) {
      const log = statSync(native.logStamp.path);
      if (log.dev !== native.logStamp.dev || log.ino !== native.logStamp.ino) return;
    }
  } catch { return; }
  return { sessionId: native.sid, assignmentHash: 'capture:' + proof.querySha256,
    queryCount: Math.max(native.queryCount, 4), queryHistoryHash: native.prefixHash,
    targetQueryHash: native.targetHash, index: native.index,
    capturedQuerySha256: proof.querySha256, capturedQueryPrefixHash: native.prefixHash };
}
export function doubaoCapturedAnswer(frontier: DoubaoExportFrontier, exported: unknown): string | undefined {
  if (!isDoubaoExportSnapshot(exported) || exported.targetMatches !== 1
    || exported.targetIndex !== frontier.index || exported.targetQueryHash !== frontier.targetQueryHash
    || exported.targetQueryPrefixHash !== frontier.capturedQueryPrefixHash) return;
  return exported.targetResponse?.trim() ? exported.targetResponse : undefined;
}
