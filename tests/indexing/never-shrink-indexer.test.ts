import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { statSync, utimesSync } from 'fs';
import { join } from 'path';
import { openDatabase } from '../../src/db/database.js';
import { changedTranscripts, sweep, topUp } from '../../src/indexing/sweep.js';
import { scopeOf } from '../../src/db/schema.js';
import type { DB } from '../../src/db/database.js';
import { indexFile, isDeferred } from '../../src/indexing/indexer.js';
import { assistantText, createCorpus, rolloutMessage, rolloutMeta, userLine, type Corpus } from '../helpers/corpus.js';

const UUID = '44444444-4444-4444-8444-444444444444';
const CLAUDE_ID = '55555555-5555-4555-8555-555555555555';
const END = Date.parse('2026-10-01T09:00:10Z');

/** Inserts a session the way the legacy import does: one row per chunk, legacy = 1. */
function insertLegacy(db: DB, id: string, rows: number, endTime: number): void {
  const sid = Number(
    db.prepare(
      `INSERT INTO sessions(id, project, source, is_subagent, first_prompt, start_time, end_time, message_count, legacy)
       VALUES (?, 'proj', ?, 0, 'old prompt', ?, ?, ?, 1)`,
    ).run(id, id.startsWith('codex-') ? 'codex' : 'claude', endTime - 1000, endTime, rows).lastInsertRowid,
  );
  for (let seq = 0; seq < rows; seq++) {
    const role = seq % 2 === 0 ? 'user' : 'assistant';
    const mid = db.prepare('INSERT INTO messages(session_sid, seq, role, ts, tools) VALUES (?, ?, ?, ?, ?)')
      .run(sid, seq, role, endTime - 1000 + seq, '').lastInsertRowid;
    db.prepare('INSERT INTO message_text(id, prose, scope) VALUES (?, ?, ?)').run(mid, `legacy row ${seq}`, scopeOf(sid, role));
  }
}

const sessionState = (db: DB, id: string) =>
  db.prepare('SELECT s.legacy AS legacy, (SELECT count(*) FROM messages m WHERE m.session_sid = s.sid) AS n FROM sessions s WHERE s.id = ?')
    .get(id) as { legacy: number; n: number };

describe('a reappearing transcript and a legacy session', () => {
  let corpus: Corpus;
  let db: DB;
  beforeEach(() => { corpus = createCorpus(); db = corpus.open(); });
  afterEach(() => corpus.cleanup());

  it('does not erase a legacy session when the rollout holds only its header', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const path = corpus.write(corpus.rolloutPath('2026-10-01', UUID), [rolloutMeta(UUID)]);

    const result = indexFile(db, corpus.file(path));

    expect(result.status).toBe('deferred');
    expect(result.reset).toBe(false);
    expect(sessionState(db, `codex-${UUID}`)).toEqual({ legacy: 1, n: 3 });
  });

  it('replaces a legacy session with a rollout that reaches its end', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const path = corpus.write(corpus.rolloutPath('2026-10-01', UUID), [
      rolloutMeta(UUID),
      rolloutMessage('user', 'first', { timestamp: '2026-10-01T09:00:05Z' }),
      rolloutMessage('assistant', 'last', { timestamp: '2026-10-01T09:00:10Z' }),
    ]);

    const result = indexFile(db, corpus.file(path));

    expect(result.status).toBe('indexed');
    expect(result.reset).toBe(true);
    expect(sessionState(db, `codex-${UUID}`)).toEqual({ legacy: 0, n: 2 });
  });

  it('replaces a legacy session with a reappearing full Claude transcript', () => {
    insertLegacy(db, CLAUDE_ID, 5, END);
    const path = corpus.write(corpus.sessionPath('-work-app', CLAUDE_ID), [
      userLine('hello', { sessionId: CLAUDE_ID, timestamp: '2026-10-01T09:00:05Z' }),
      assistantText('hi there', { sessionId: CLAUDE_ID, timestamp: '2026-10-01T09:00:10Z' }),
    ]);

    const result = indexFile(db, corpus.file(path));

    expect(result.status).toBe('indexed');
    expect(result.reset).toBe(true);
    expect(sessionState(db, CLAUDE_ID).legacy).toBe(0);
  });

  const deferredRow = (d: DB) => d.prepare("SELECT value FROM meta WHERE key LIKE 'deferred:%'").all();

  it('does not measure an unchanged deferred file again, even on a new connection', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const lines = (ts: string) => [rolloutMeta(UUID), rolloutMessage('user', 'x', { timestamp: ts })];
    const path = corpus.write(corpus.rolloutPath('2026-10-01', UUID), lines('2026-10-01T09:00:01Z'));
    const before = statSync(path);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(deferredRow(db)).toHaveLength(1);

    // Same size, mtime and inode, but content that would now cover: only a fresh measurement could see it.
    corpus.write(path, lines('2026-10-01T09:00:11Z'));
    utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);
    const other = openDatabase(join(corpus.dataDir, 'history.db'));
    try {
      expect(indexFile(other, corpus.file(path)).status).toBe('deferred');
    } finally {
      other.close();
    }
  });

  it('measures a deferred file again once it changes, then takes over and drops the record', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const path = corpus.write(corpus.rolloutPath('2026-10-01', UUID), [
      rolloutMeta(UUID), rolloutMessage('user', 'x', { timestamp: '2026-10-01T09:00:01Z' }),
    ]);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');

    corpus.append(path, [rolloutMessage('assistant', 'y', { timestamp: '2026-10-01T09:00:12Z' })]);
    const result = indexFile(db, corpus.file(path));

    expect(result.status).toBe('indexed');
    expect(result.reset).toBe(true);
    expect(deferredRow(db)).toHaveLength(0);
  });

  it('counts a deferred file in a sweep and then no longer sees it as changed', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    corpus.write(corpus.rolloutPath('2026-10-01', UUID), [rolloutMeta(UUID)]);

    const first = sweep(db);
    const second = sweep(db);

    expect(first).toMatchObject({ changed: 1, deferred: 1, indexed: 0 });
    expect(second).toMatchObject({ changed: 0, deferred: 0, indexed: 0 });
    expect(sessionState(db, `codex-${UUID}`)).toEqual({ legacy: 1, n: 3 });
  });

  it('does not count a deferred file as behind in a top-up or in the changed list', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    corpus.write(corpus.rolloutPath('2026-10-01', UUID), [rolloutMeta(UUID)]);

    expect(topUp(db, 1000)).toMatchObject({ indexed: 0, behind: 1 });
    expect(sweep(db)).toMatchObject({ deferred: 1 });
    expect(topUp(db, 1000)).toMatchObject({ indexed: 0, behind: 0 });
    expect(changedTranscripts(db).changed).toHaveLength(0);
  });

  it('leaves a takeover to a sweep: a top-up measures and writes nothing', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const covering = corpus.write(corpus.rolloutPath('2026-10-01', UUID), [
      rolloutMeta(UUID),
      rolloutMessage('user', 'one', { timestamp: '2026-10-01T09:00:05Z' }),
      rolloutMessage('assistant', 'two', { timestamp: '2026-10-01T09:00:08Z' }),
      rolloutMessage('user', 'three', { timestamp: '2026-10-01T09:00:10Z' }),
    ]);
    const other = '66666666-6666-4666-8666-666666666666';
    insertLegacy(db, `codex-${other}`, 3, END);
    corpus.write(corpus.rolloutPath('2026-10-01', other), [rolloutMeta(other)]);

    expect(topUp(db, 60_000)).toMatchObject({ indexed: 0, behind: 2 });
    expect(topUp(db, 60_000)).toMatchObject({ indexed: 0, behind: 2 });
    expect(sessionState(db, `codex-${UUID}`)).toEqual({ legacy: 1, n: 3 });
    expect(sessionState(db, `codex-${other}`)).toEqual({ legacy: 1, n: 3 });
    expect(deferredRow(db)).toHaveLength(0);
    expect(indexFile(db, corpus.file(covering), { deadline: Date.now() + 60_000 })).toMatchObject({ status: 'unchanged', complete: false });

    expect(sweep(db)).toMatchObject({ indexed: 1, reset: 1, deferred: 1 });
    expect(sessionState(db, `codex-${UUID}`)).toEqual({ legacy: 0, n: 3 });
    expect(sessionState(db, `codex-${other}`)).toEqual({ legacy: 1, n: 3 });
    expect(topUp(db, 60_000)).toMatchObject({ indexed: 0, behind: 0 });
  });

  it('stops reporting a file as deferred once another file has taken the archived session over', () => {
    insertLegacy(db, `codex-${UUID}`, 3, END);
    const a = corpus.write(corpus.rolloutPath('2026-10-01', UUID), [rolloutMeta(UUID)]);
    expect(indexFile(db, corpus.file(a)).status).toBe('deferred');
    expect(isDeferred(db, corpus.file(a))).toBe(true);

    const b = corpus.write(corpus.codexPath('-work-app', `codex-${UUID}`), [
      { type: 'user', cwd: '/work/app', timestamp: '2026-10-01T09:00:05Z', message: { role: 'user', content: 'one' } },
      { type: 'assistant', timestamp: '2026-10-01T09:00:08Z', message: { role: 'assistant', content: 'two' } },
      { type: 'user', timestamp: '2026-10-01T09:00:10Z', message: { role: 'user', content: 'three' } },
    ]);
    expect(indexFile(db, corpus.file(b)).reset).toBe(true);

    expect(isDeferred(db, corpus.file(a))).toBe(false);
    expect(changedTranscripts(db).changed.map((f) => f.path)).toContain(a);
  });
});
