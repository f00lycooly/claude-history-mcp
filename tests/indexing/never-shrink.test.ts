import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeSync, openSync } from 'fs';
import { covers, measureFile, storedCoverage } from '../../src/indexing/never-shrink.js';
import { indexFile } from '../../src/indexing/indexer.js';
import { assistantText, createCorpus, rolloutMessage, rolloutMeta, toolResult, toolUse, type Corpus } from '../helpers/corpus.js';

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
