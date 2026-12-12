import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { hashFile } from '../../src/adapters/evidence.ts';
import { initialState, parseProjectState } from '../../src/domain/project-state.ts';
import {
  attachEvidence,
  createTask,
  hashText,
  transitionTask,
  type Evidence,
  type Task,
  type TaskStatus,
} from '../../src/domain/task.ts';

const NOW = '2026-01-01T00:00:00.000Z';
const LATER = '2026-01-01T01:00:00.000Z';
const CREATED = '2026-01-01T00:00:00.000Z';

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  return {
    id: 'ev-1',
    kind: 'command',
    ref: 'npm test',
    sha256: hashText('npm test'),
    recordedAt: NOW,
    ...overrides,
  };
}

function taskIn(status: TaskStatus): Task {
  const pending = createTask({ id: 't-1', title: 'Ship workflow', now: NOW });
  if (status === 'pending') return pending;
  if (status === 'cancelled') return transitionTask(pending, 'cancelled', NOW);
  const started = transitionTask(pending, 'in_progress', NOW);
  if (status === 'in_progress') return started;
  if (status === 'blocked') return transitionTask(started, 'blocked', NOW);
  return transitionTask(attachEvidence(started, evidence({ kind: 'file', ref: 'src/x.ts', sha256: hashText('x') }), NOW), 'done', NOW);
}

describe('task aggregate', () => {
  test('createTask defaults to pending with no evidence, trimmed title and equal timestamps', () => {
    const task = createTask({ id: 't-1', title: '  Ship workflow  ', requirement: 'R1', now: NOW });
    assert.deepEqual(task, {
      id: 't-1',
      title: 'Ship workflow',
      requirement: 'R1',
      status: 'pending',
      evidence: [],
      createdAt: NOW,
      updatedAt: NOW,
    });
    assert.equal(createTask({ id: 't-2', title: 'x'.repeat(200), now: NOW }).title.length, 200);
  });

  test('createTask rejects empty, whitespace-only and over-200 titles', () => {
    for (const title of ['', '   ', 'x'.repeat(201)]) {
      assert.throws(() => createTask({ id: 't-1', title, now: NOW }), /invalid task title/);
    }
  });

  test('hashText matches the known sha256 vectors', () => {
    assert.equal(hashText(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(hashText('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('transition matrix: only the allowed edges succeed, all others reject', () => {
    const allowed: Record<TaskStatus, TaskStatus[]> = {
      pending: ['in_progress', 'cancelled'],
      in_progress: ['blocked', 'done', 'cancelled'],
      blocked: ['in_progress', 'cancelled'],
      done: [],
      cancelled: [],
    };
    const statuses: TaskStatus[] = ['pending', 'in_progress', 'blocked', 'done', 'cancelled'];
    for (const from of statuses) {
      for (const to of statuses) {
        const task = taskIn(from);
        // in_progress -> done is a legal edge but file-evidence-gated; give
        // that subject file evidence so the edge itself is what is exercised.
        const subject = from === 'in_progress' && to === 'done' ? attachEvidence(task, evidence({ kind: 'file', ref: 'src/x.ts', sha256: hashText('x') }), LATER) : task;
        const attempt = () => transitionTask(subject, to, LATER);
        if (allowed[from].includes(to)) {
          assert.equal(attempt().status, to, `${from} -> ${to} must succeed`);
          assert.equal(attempt().updatedAt, LATER);
        } else {
          assert.throws(attempt, /invalid task transition/, `${from} -> ${to} must reject`);
        }
        assert.equal(task.status, from, 'transitionTask must not mutate the source task');
      }
    }
  });

  test('same-status transition rejects with a pinned message', () => {
    assert.throws(() => transitionTask(taskIn('pending'), 'pending', LATER), /invalid task transition: pending -> pending is a same-status transition/);
  });

  test('done without file evidence rejects; done with file evidence succeeds', () => {
    const started = taskIn('in_progress');
    assert.throws(() => transitionTask(started, 'done', LATER), /cannot transition task to done without file evidence/);
    const withNote = attachEvidence(started, evidence({ kind: 'note', ref: 'just a note', sha256: hashText('just a note') }), LATER);
    assert.throws(() => transitionTask(withNote, 'done', LATER), /cannot transition task to done without file evidence/);
    const withCommand = attachEvidence(withNote, evidence({ id: 'ev-2', outputSha256: hashText('green output') }), LATER);
    assert.throws(() => transitionTask(withCommand, 'done', LATER), /cannot transition task to done without file evidence/);
    const withFile = attachEvidence(withCommand, evidence({ id: 'ev-3', kind: 'file', ref: 'src/x.ts', sha256: hashText('x') }), LATER);
    assert.equal(transitionTask(withFile, 'done', LATER).status, 'done');
  });

  test('transitionTask stores a trimmed reason as lastReason and rejects over-500 reasons', () => {
    const moved = transitionTask(taskIn('pending'), 'in_progress', LATER, '  starting now  ');
    assert.equal(moved.lastReason, 'starting now');
    assert.throws(
      () => transitionTask(taskIn('pending'), 'in_progress', LATER, 'x'.repeat(501)),
      /invalid task transition reason/,
    );
  });

  test('attachEvidence appends immutably and never mutates the original task', () => {
    const before = taskIn('in_progress');
    const after = attachEvidence(before, evidence({ summary: 'green run' }), LATER);
    assert.equal(before.evidence.length, 0);
    assert.equal(before.updatedAt, NOW);
    assert.equal(after.evidence.length, 1);
    assert.equal(after.evidence[0].summary, 'green run');
    assert.equal(after.updatedAt, LATER);
    assert.notEqual(after, before);
    assert.notEqual(after.evidence, before.evidence);
  });

  test('attachEvidence rejects evidence on terminal tasks', () => {
    for (const status of ['done', 'cancelled'] as TaskStatus[]) {
      assert.throws(() => attachEvidence(taskIn(status), evidence(), LATER), /cannot attach evidence/);
    }
  });
});

describe('project state tasks field', () => {
  const oldState = {
    schemaVersion: 1,
    project: { rootPath: '/work/p', name: 'p' },
    createdAt: CREATED,
    setups: {},
  };

  test('initialState includes an empty tasks array', () => {
    assert.deepEqual(initialState('/work/p', CREATED).tasks, []);
  });

  test('an older persisted state without tasks loads with tasks defaulting to []', () => {
    assert.deepEqual(parseProjectState(oldState).tasks, []);
  });

  test('a persisted state with tasks roundtrips unchanged', () => {
    const task = attachEvidence(taskIn('in_progress'), evidence({ outputSha256: hashText('green output') }), LATER);
    const state = { ...parseProjectState(oldState), tasks: [task] };
    assert.deepEqual(parseProjectState(state), state);
  });

  test('wrong-typed tasks or entries missing required fields reject', () => {
    assert.throws(() => parseProjectState({ ...oldState, tasks: 'nope' }), /invalid gentle-mcp state/);
    assert.throws(() => parseProjectState({ ...oldState, tasks: [{ id: 't-1' }] }), /invalid gentle-mcp state/);
    const brokenEvidence = { ...taskIn('pending'), evidence: [{ id: 'e', kind: 'note', ref: 'r', recordedAt: NOW }] };
    assert.throws(() => parseProjectState({ ...oldState, tasks: [brokenEvidence] }), /invalid gentle-mcp state/);
  });
});

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), 'gentle-mcp-evidence-'));
}

describe('evidence file hashing adapter', () => {
  test('hashFile returns the sha256 of the file bytes for a relative ref inside the project', () => {
    const root = tempProject();
    const bytes = 'hello evidence\n';
    writeFileSync(join(root, 'proof.txt'), bytes);
    const expected = createHash('sha256').update(bytes, 'utf8').digest('hex');
    assert.equal(hashFile(root, 'proof.txt'), expected);
    assert.equal(hashFile(root, join(root, 'proof.txt')), expected, 'an absolute ref inside the project is allowed');
  });

  test('hashFile rejects ../ traversal, absolute paths outside the project and missing files', () => {
    const root = tempProject();
    writeFileSync(join(root, '..', 'outside.txt'), 'outside');
    assert.throws(() => hashFile(root, '../outside.txt'), /escapes project/);
    assert.throws(() => hashFile(root, join(tmpdir(), 'outside.txt')), /escapes project/);
    assert.throws(() => hashFile(root, 'missing.txt'), /not found/);
  });

  test('hashFile rejects directories and files over the 10 MiB cap', () => {
    const root = tempProject();
    mkdirSync(join(root, 'adir'));
    assert.throws(() => hashFile(root, 'adir'), /not a regular file/);
    const big = join(root, 'big.bin');
    writeFileSync(big, '');
    truncateSync(big, 10 * 1024 * 1024 + 1);
    assert.throws(() => hashFile(root, 'big.bin'), /10 MiB/);
  });

  test('hashFile rejects a symlink that escapes the project root', (t) => {
    const root = tempProject();
    const outside = join(tmpdir(), `gentle-mcp-outside-${process.pid}.txt`);
    writeFileSync(outside, 'outside');
    let ref = 'link.txt';
    let linked = true;
    try {
      symlinkSync(outside, join(root, 'link.txt'), 'file');
    } catch {
      linked = false;
    }
    if (!linked) {
      // Fall back to a directory junction, which needs no privilege on Windows.
      try {
        const outsideDir = join(tmpdir(), `gentle-mcp-outside-dir-${process.pid}`);
        mkdirSync(outsideDir, { recursive: true });
        writeFileSync(join(outsideDir, 'secret.txt'), 'outside');
        symlinkSync(outsideDir, join(root, 'linkdir'), 'junction');
        ref = join('linkdir', 'secret.txt');
        linked = true;
      } catch {
        linked = false;
      }
    }
    if (!linked) {
      t.skip('neither symlink nor junction creation is permitted on this platform/user');
      return;
    }
    assert.throws(() => hashFile(root, ref), /escapes project/);
  });
});
