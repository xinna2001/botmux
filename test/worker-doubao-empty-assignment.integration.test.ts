import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pause, startScenario, tmuxAvailable } from './helpers/worker-doubao-scenario.js';

describe.skipIf(process.platform === 'win32' || !tmuxAvailable)('Doubao empty assignment with durable capture', () => {
  it.each(['tmux', 'pty'] as const)('collects a fresh first reply and two repeated questions exactly once on %s', async backend => {
    const s = startScenario({ fresh: true, exportOnly: true, emptyAssignment: true, backend });
    await s.waitUntil(() => s.messages.some(msg => msg.type === 'ready'), 'worker ready');
    const exported = () => JSON.parse(readFileSync(join(s.ctlDir, 'export.json'), 'utf8')) as Array<{ query: string; response: string }>;
    await s.waitUntil(() => exported().length === 1, 'first input accepted by native export');
    s.control('finish-1', 'EMPTY_ASSIGNMENT_FIRST');
    await s.waitUntil(() => s.finals('om_turn_1').length === 1, 'fresh empty-assignment reply', 60_000);
    for (const n of [2, 3]) {
      const input = `<session_id>${s.sessionId}</session_id>\n<user_message>same complete question</user_message>`;
      s.sendMessage(`om_turn_${n}`, input);
      try { await s.waitUntil(() => exported().length === n, 'repeated input accepted'); }
      catch (error) {
        throw new Error(String(error) + '\nExport diagnostic: ' + JSON.stringify({
          count: exported().length, firstInputs: exported().filter(row => row.query.includes('first task')).length,
          repeatedInputs: exported().filter(row => row.query.includes('same complete question')).length,
          repeatedPastes: s.pastes('same complete question'),
          proofOwners: readdirSync(join(s.dataDir, 'doubao-capture-proofs')).filter(file => file.endsWith('.json'))
            .map(file => { const proof = JSON.parse(readFileSync(join(s.dataDir, 'doubao-capture-proofs', file), 'utf8'));
              return { turnId: proof.turnId, written: proof.written === true, bound: !!proof.native }; }),
        }));
      }
      s.control(`finish-${n}`, `EMPTY_ASSIGNMENT_REPEAT_${n}`);
      await s.waitUntil(() => s.finals(`om_turn_${n}`).length === 1, 'repeated reply', 60_000);
    }
    await pause(1_500);
    expect(s.assignmentText()).toBe('');
    expect(readFileSync(s.trajectory, 'utf8')).not.toContain('EMPTY_ASSIGNMENT');
    expect(s.finals('om_turn_1').map((row: any) => row.content)).toEqual(['EMPTY_ASSIGNMENT_FIRST']);
    expect(s.finals('om_turn_2').map((row: any) => row.content)).toEqual(['EMPTY_ASSIGNMENT_REPEAT_2']);
    expect(s.finals('om_turn_3').map((row: any) => row.content)).toEqual(['EMPTY_ASSIGNMENT_REPEAT_3']);
    const dir = join(s.dataDir, 'doubao-capture-proofs');
    expect(existsSync(dir)).toBe(true);
    const proofs = readdirSync(dir).map(file => JSON.parse(readFileSync(join(dir, file), 'utf8')));
    expect(new Set(proofs.map(p => p.captureId)).size).toBe(3);
    expect(proofs.every(p => p.written && p.native?.sid && p.procStart)).toBe(true);
  }, 180_000);

  it.each([false, true])('recovers a surviving process after observer reattach without resending its input (catalogue-only=%s)', async noNativeDirectory => {
    const s = startScenario({ fresh: true, exportOnly: true, emptyAssignment: true, noNativeDirectory });
    const proofDir = join(s.dataDir, 'doubao-capture-proofs');
    await s.waitUntil(() => existsSync(proofDir) && readdirSync(proofDir).some(file =>
      JSON.parse(readFileSync(join(proofDir, file), 'utf8')).native), 'native query proof bound', 60_000);
    await s.restartObserver();
    await s.waitUntil(() => s.messages.filter(msg => msg.type === 'ready').length >= 2, 'new observer ready');
    s.control('finish-1', 'EMPTY_ASSIGNMENT_REATTACH');
    await s.waitUntil(() => s.finals('om_turn_1').length === 1, 'same process reply after reattach', 60_000);
    expect(s.pastes('first task')).toBe(1);
    expect(s.finals('om_turn_1').map((row: any) => row.content)).toEqual(['EMPTY_ASSIGNMENT_REATTACH']);
    expect(s.assignmentText()).toBe('');
  }, 150_000);
  it('collects the first native answer when the session has no log files at all', async () => {
    const s = startScenario({ fresh: true, exportOnly: true, emptyAssignment: true, noNativeLogs: true });
    await s.waitUntil(() => JSON.parse(readFileSync(join(s.ctlDir, 'export.json'), 'utf8')).length === 1,
      'log-free input accepted');
    s.control('finish-1', 'NO_NATIVE_LOGS_FIRST');
    await s.waitUntil(() => s.finals('om_turn_1').length === 1, 'directory-bound first reply', 60_000);
    expect(s.finals('om_turn_1').map((row: any) => row.content)).toEqual(['NO_NATIVE_LOGS_FIRST']);
    expect(existsSync(s.trajectory)).toBe(false);
    expect(s.assignmentText()).toBe('');
  }, 100_000);
  it('collects catalogue-only first and repeated answers without a native SID directory', async () => {
    const s = startScenario({ fresh: true, exportOnly: true, emptyAssignment: true, noNativeDirectory: true });
    const exported = () => JSON.parse(readFileSync(join(s.ctlDir, 'export.json'), 'utf8'));
    for (const n of [1, 2, 3]) {
      if (n > 1) s.sendMessage(`om_turn_${n}`, `<session_id>${s.sessionId}</session_id>\n<user_message>repeat question</user_message>`);
      await s.waitUntil(() => exported().length === n, 'catalogue-only input accepted', 60_000);
      s.control(`finish-${n}`, `CATALOGUE_ONLY_${n}`);
      await s.waitUntil(() => s.finals(`om_turn_${n}`).length === 1, 'catalogue-only answer', 60_000);
      expect(s.finals(`om_turn_${n}`).map((row: any) => row.content)).toEqual([`CATALOGUE_ONLY_${n}`]);
    }
    expect(existsSync(s.trajectory)).toBe(false);
    expect(s.assignmentText()).toBe('');
    const proofs = readdirSync(join(s.dataDir, 'doubao-capture-proofs')).filter(file => file.endsWith('.json'))
      .map(file => JSON.parse(readFileSync(join(s.dataDir, 'doubao-capture-proofs', file), 'utf8')));
    expect(proofs.every(p => p.native.catalogueCwd)).toBe(true);
    expect(new Set(proofs.map(p => p.captureId)).size).toBe(3);
  }, 180_000);
});
