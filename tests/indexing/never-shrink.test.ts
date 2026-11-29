import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeSync, openSync } from 'fs';
import { covers, measureFile, storedCoverage } from '../../src/indexing/never-shrink.js';
import { indexFile } from '../../src/indexing/indexer.js';
import {
  assistantText, codexLine, createCorpus, rolloutCall, rolloutMessage, rolloutMeta, rolloutOutput, toolResult, toolUse, type Corpus,
} from '../helpers/corpus.js';

describe('covers', () => {
  it('accepts a candidate equal to the stored session', () => {
    expect(covers({ count: 5, endTime: 100, legacy: 0 }, { count: 5, endTime: 100 })).toBe(true);
  });

  it('rejects a candidate with fewer rows', () => {
    expect(covers({ count: 5, endTime: 100, legacy: 0 }, { count: 4, endTime: 200 })).toBe(false);
  });

  it('rejects a candidate that ends earlier', () => {
    expect(covers({ count: 5, endTime: 100, legacy: 0 }, { count: 9, endTime: 99 })).toBe(false);
  });

  it('rejects a candidate without a time when the stored session has one', () => {
    expect(covers({ count: 5, endTime: 100, legacy: 0 }, { count: 9, endTime: null })).toBe(false);
  });

  it('ignores the count of a session of imported chunks', () => {
    expect(covers({ count: 50, endTime: 100, legacy: 1 }, { count: 2, endTime: 100 })).toBe(true);
  });

  it('still compares the count of a session whose rows a rebuild carried over', () => {
    expect(covers({ count: 5, endTime: 100, legacy: 2 }, { count: 4, endTime: 100 })).toBe(false);
  });

  it('accepts when neither side has a time and the count holds', () => {
    expect(covers({ count: 3, endTime: null, legacy: 0 }, { count: 3, endTime: null })).toBe(true);
  });

  it('accepts an empty candidate for an empty stored session', () => {
    expect(covers({ count: 0, endTime: null, legacy: 0 }, { count: 0, endTime: null })).toBe(true);
  });
});

describe('measureFile and storedCoverage', () => {
  let corpus: Corpus;
  beforeEach(() => { corpus = createCorpus(); });
  afterEach(() => corpus.cleanup());

  const measure = (path: string) => {
    const fd = openSync(path, 'r');
    try { return measureFile(fd, corpus.file(path)); } finally { closeSync(fd); }
  };

  it('measures a rollout with only a header as empty', () => {
    const uuid = '11111111-1111-4111-8111-111111111111';
    const path = corpus.write(corpus.rolloutPath('2026-10-01', uuid), [rolloutMeta(uuid)]);

    expect(measure(path)).toEqual({ count: 0, endTime: null });
  });

  it('counts the rows and takes the latest time', () => {
    const uuid = '22222222-2222-4222-8222-222222222222';
    const path = corpus.write(corpus.rolloutPath('2026-10-01', uuid), [
      rolloutMeta(uuid),
      rolloutMessage('user', 'first', { timestamp: '2026-10-01T09:00:01Z' }),
      rolloutMessage('assistant', 'second', { timestamp: '2026-10-01T09:00:05Z' }),
    ]);

    expect(measure(path)).toEqual({ count: 2, endTime: Date.parse('2026-10-01T09:00:05Z') });
  });

  it('reads the stored count, end time and legacy flag of an indexed session', () => {
    const uuid = '33333333-3333-4333-8333-333333333333';
    const path = corpus.write(corpus.rolloutPath('2026-10-01', uuid), [
      rolloutMeta(uuid),
      rolloutMessage('user', 'first', { timestamp: '2026-10-01T09:00:01Z' }),
      rolloutMessage('assistant', 'second', { timestamp: '2026-10-01T09:00:05Z' }),
    ]);
    const db = corpus.open();
    indexFile(db, corpus.file(path));
    const sid = (db.prepare('SELECT sid FROM sessions').get() as { sid: number }).sid;

    expect(storedCoverage(db, sid)).toEqual({ count: 2, endTime: Date.parse('2026-10-01T09:00:05Z'), legacy: 0 });
  });

  it('measures the same end time the index stores when later lines merge into an earlier row', () => {
    const path = corpus.write(corpus.sessionPath('-work-app', 's9'), [
      toolUse('Bash', { command: 'ls' }, { id: 'm1', toolUseId: 't1', timestamp: '2026-10-01T09:00:01Z' }),
      assistantText('more of the turn', { id: 'm1', timestamp: '2026-10-01T09:00:02Z' }),
      toolResult('done', { toolUseId: 't1', timestamp: '2026-10-01T09:00:09Z' }),
    ]);
    const db = corpus.open();
    indexFile(db, corpus.file(path));
    const sid = (db.prepare('SELECT sid FROM sessions').get() as { sid: number }).sid;
    const stored = storedCoverage(db, sid);

    const measured = measure(path);

    expect(stored.endTime).toBe(Date.parse('2026-10-01T09:00:09Z'));
    expect(measured.endTime).toBe(stored.endTime);
    expect(measured.count).toBe(stored.count);
    expect(covers(stored, measured)).toBe(true);
  });
});

describe('one conversation as a Codex feed and as a rollout', () => {
  let corpus: Corpus;
  beforeEach(() => { corpus = createCorpus(); });
  afterEach(() => corpus.cleanup());

  // Current behaviour, recorded: the feed keeps the assistant's text and its tool call as two rows,
  // the rollout merges them into one, so a complete rollout does not cover a feed copy of the
  // same conversation and is deferred.
  it('counts one row fewer in the rollout than in the feed when a turn has text and a tool call', () => {
    const FEED = '88888888-8888-4888-8888-888888888888';
    const ROLL = '99999999-9999-4999-8999-999999999999';
    const ts = (s: number) => `2026-10-01T09:00:${String(s).padStart(2, '0')}Z`;
    const feedId = `codex-${FEED}`;
    const feed = corpus.write(corpus.codexPath('-work-app', feedId), [
      codexLine('user', 'run the tests', { sessionId: feedId, timestamp: ts(1) }),
      codexLine('assistant', 'running them', { sessionId: feedId, timestamp: ts(2) }),
      { ...toolUse('shell', { command: ['npm', 'test'] }, { sessionId: feedId, timestamp: ts(3), toolUseId: 'c1' }), source_provider: 'codex' },
      { ...toolResult('42 passed', { sessionId: feedId, timestamp: ts(4), toolUseId: 'c1' }), source_provider: 'codex' },
      codexLine('assistant', 'all green', { sessionId: feedId, timestamp: ts(5) }),
      codexLine('user', 'thanks', { sessionId: feedId, timestamp: ts(6) }),
    ]);
    const roll = corpus.write(corpus.rolloutPath('2026-10-01', ROLL), [
      rolloutMeta(ROLL, { timestamp: ts(0) }),
      rolloutMessage('user', 'run the tests', { timestamp: ts(1) }),
      rolloutMessage('assistant', 'running them', { timestamp: ts(2) }),
      rolloutCall('shell', { command: ['npm', 'test'] }, 'c1', { timestamp: ts(3) }),
      rolloutOutput('c1', '42 passed', { timestamp: ts(4) }),
      rolloutMessage('assistant', 'all green', { timestamp: ts(5) }),
      rolloutMessage('user', 'thanks', { timestamp: ts(6) }),
    ]);
    const db = corpus.open();
    indexFile(db, corpus.file(feed));
    indexFile(db, corpus.file(roll));
    const sid = (id: string) => (db.prepare('SELECT sid FROM sessions WHERE id = ?').get(id) as { sid: number }).sid;
    const f = storedCoverage(db, sid(feedId));
    const r = storedCoverage(db, sid(`codex-${ROLL}`));
    const fd = openSync(roll, 'r');
    const m = measureFile(fd, corpus.file(roll));
    closeSync(fd);
    expect(f).toEqual({ count: 5, endTime: Date.parse(ts(6)), legacy: 0 });
    expect(r).toEqual({ count: 4, endTime: Date.parse(ts(6)), legacy: 0 });
    expect(m).toEqual({ count: 4, endTime: Date.parse(ts(6)) });
    expect(covers({ ...f, legacy: 2 }, m)).toBe(false);
  });
});
