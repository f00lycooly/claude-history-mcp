import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renameSync, statSync, truncateSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { openDatabase, type DB } from '../../src/db/database.js';
import { indexFile, isDeferred } from '../../src/indexing/indexer.js';
import * as neverShrink from '../../src/indexing/never-shrink.js';
import { rebuild } from '../../src/indexing/rebuild.js';
import { changedTranscripts, sweep, topUp } from '../../src/indexing/sweep.js';
import { assistantText, createCorpus, userLine, type Corpus } from '../helpers/corpus.js';

const SID = 'r1';
const ts = (s: number) => `2026-10-01T09:00:${String(s).padStart(2, '0')}Z`;
const text = (lines: object[]) => lines.map((l) => JSON.stringify(l) + '\n').join('');

/** Four rows ending at 09:00:40. */
const original = () => [
  userLine('one', { timestamp: ts(10) }),
  assistantText('two', { timestamp: ts(20), id: 'm2' }),
  userLine('three', { timestamp: ts(30) }),
  assistantText('four', { timestamp: ts(40), id: 'm4' }),
];

describe('a stored transcript replaced by one with less', () => {
  let corpus: Corpus;
  let db: DB;
  let path: string;
  beforeEach(() => {
    corpus = createCorpus();
    db = corpus.open();
    path = corpus.write(corpus.sessionPath('-work-app', SID), original());
    expect(indexFile(db, corpus.file(path)).status).toBe('indexed');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    corpus.cleanup();
  });

  const state = () => db.prepare(
    `SELECT s.end_time AS end, (SELECT count(*) FROM messages m WHERE m.session_sid = s.sid) AS n FROM sessions s WHERE s.id = ?`,
  ).get(SID) as { end: number; n: number };
  const fileRow = () => db.prepare('SELECT size, mtime, ino, head, offset FROM files WHERE path = ?').get(path);
  const prose = () => (db.prepare(
    `SELECT t.prose AS prose FROM messages m JOIN message_text t ON t.id = m.id JOIN sessions s ON s.sid = m.session_sid
     WHERE s.id = ? ORDER BY m.seq`,
  ).all(SID) as { prose: string }[]).map((r) => r.prose);
  const deferrals = () => db.prepare("SELECT key FROM meta WHERE key LIKE 'deferred:%'").pluck().all();
  const full = { end: Date.parse(ts(40)), n: 4 };

  it('defers a file truncated below the stored offset, keeping its rows, end time and file row', () => {
    const row = fileRow();
    truncateSync(path, Buffer.byteLength(text(original().slice(0, 2))) + 3);

    const result = indexFile(db, corpus.file(path));

    expect(result).toMatchObject({ status: 'deferred', reset: false, complete: true });
    expect(state()).toEqual(full);
    expect(fileRow()).toEqual(row);
    expect(deferrals()).toEqual([`deferred:${path}`]);
    expect(isDeferred(db, corpus.file(path))).toBe(true);
  });

  it('defers a file whose inode was replaced by one with fewer rows', () => {
    const replacement = join(corpus.root, 'replacement.jsonl');
    writeFileSync(replacement, text([userLine('a much longer opening line than before, to be sure', { timestamp: ts(50) })]));
    renameSync(replacement, path);

    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(state()).toEqual(full);
    expect(prose()).toEqual(['one', 'two', 'three', 'four']);
  });

  it('defers a file rewritten in place at the same length with fewer rows and an earlier end', () => {
    const size = statSync(path).size;
    const first = userLine('', { timestamp: ts(5) });
    const pad = size - Buffer.byteLength(text([first]));
    writeFileSync(path, text([userLine('x'.repeat(pad), { timestamp: ts(5) })]));
    expect(statSync(path).size).toBe(size);

    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(state()).toEqual(full);
  });

  it('resets and indexes again from zero when the replacement covers the session', () => {
    const replacement = join(corpus.root, 'replacement.jsonl');
    writeFileSync(replacement, text([
      userLine('uno', { timestamp: ts(10) }),
      assistantText('dos', { timestamp: ts(20), id: 'n2' }),
      userLine('tres', { timestamp: ts(30) }),
      assistantText('cuatro', { timestamp: ts(40), id: 'n4' }),
      userLine('cinco', { timestamp: ts(50) }),
    ]));
    renameSync(replacement, path);

    const result = indexFile(db, corpus.file(path));

    expect(result).toMatchObject({ status: 'indexed', reset: true });
    expect(prose()).toEqual(['uno', 'dos', 'tres', 'cuatro', 'cinco']);
    expect(deferrals()).toHaveLength(0);
  });

  it('does not measure an unchanged deferred file again, and takes it over once it grows to cover', () => {
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');

    const measure = vi.spyOn(neverShrink, 'measureFile');
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(changedTranscripts(db).changed).toHaveLength(0);
    expect(measure).not.toHaveBeenCalled();

    corpus.append(path, [
      assistantText('b', { timestamp: ts(25), id: 'k2' }),
      userLine('c', { timestamp: ts(35) }),
      assistantText('d', { timestamp: ts(45), id: 'k4' }),
    ]);
    const result = indexFile(db, corpus.file(path));

    expect(measure).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'indexed', reset: true });
    expect(prose()).toEqual(['short', 'b', 'c', 'd']);
    expect(deferrals()).toHaveLength(0);
  });

  it('keeps an unchanged deferred file deferred even when only a fresh measurement would see it cover', () => {
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    const before = statSync(path);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');

    // Same size, mtime and inode; content changed in place.
    writeFileSync(path, text([userLine('shorx', { timestamp: ts(15) })]));
    utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);

    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(state()).toEqual(full);
  });

  it('measures a deferred file again from zero once it grows past the stale offset, not from that offset', () => {
    // A head longer than the hashed prefix, so the head check alone cannot see the rewrite.
    const words = (w: string, n: number) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');
    const big = userLine(words('head', 1000), { timestamp: ts(1) });
    const lines = [big, ...original()];
    writeFileSync(path, text(lines));
    indexFile(db, corpus.file(path));
    expect(state().n).toBe(5);

    truncateSync(path, Buffer.byteLength(text(lines.slice(0, 2))));
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');

    corpus.append(path, [
      assistantText(words('p', 40), { timestamp: ts(42), id: 'q2' }),
      userLine(words('q', 40), { timestamp: ts(43) }),
      assistantText(words('r', 40), { timestamp: ts(44), id: 'q4' }),
      userLine(words('s', 40), { timestamp: ts(45) }),
    ]);
    expect(statSync(path).size).toBeGreaterThan(Buffer.byteLength(text(lines)));
    const result = indexFile(db, corpus.file(path));

    expect(result).toMatchObject({ status: 'indexed', reset: true });
    expect(prose()).toEqual([words('head', 1000), 'one', words('p', 40), words('q', 40), words('r', 40), words('s', 40)]);
  });

  it('leaves a replaced file to a sweep under a deadline: nothing measured, reset or recorded', () => {
    const row = fileRow();
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    const measure = vi.spyOn(neverShrink, 'measureFile');

    const result = indexFile(db, corpus.file(path), { deadline: Date.now() + 60_000 });

    expect(result).toMatchObject({ status: 'unchanged', reset: false, complete: false });
    expect(measure).not.toHaveBeenCalled();
    expect(state()).toEqual(full);
    expect(fileRow()).toEqual(row);
    expect(deferrals()).toHaveLength(0);
  });

  it('counts a replaced file deferred in a sweep, then sees it as neither changed nor behind', () => {
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);

    expect(topUp(db, 60_000)).toMatchObject({ indexed: 0, behind: 1 });
    expect(sweep(db)).toMatchObject({ changed: 1, deferred: 1, reset: 0, indexed: 0 });
    expect(sweep(db)).toMatchObject({ changed: 0, deferred: 0 });
    expect(topUp(db, 60_000)).toMatchObject({ indexed: 0, behind: 0 });
    expect(state()).toEqual(full);
  });

  it('re-checks coverage inside the commit: a session that grew after the measurement is not reset', () => {
    const replacement = join(corpus.root, 'replacement.jsonl');
    writeFileSync(replacement, text([...original(), userLine('five', { timestamp: ts(50) })]));
    renameSync(replacement, path);
    const real = neverShrink.storedCoverage;
    vi.spyOn(neverShrink, 'storedCoverage').mockImplementationOnce((d, sid, schema) => {
      const before = real(d, sid, schema);
      // Another indexer adds rows to the session after the coverage check, before the commit.
      const insert = db.prepare('INSERT INTO messages(session_sid, seq, role, ts, tools) VALUES (?, ?, ?, ?, ?)');
      for (let seq = 100; seq < 103; seq++) insert.run(sid, seq, 'user', Date.parse(ts(55)), '');
      db.prepare('UPDATE sessions SET end_time = ? WHERE sid = ?').run(Date.parse(ts(55)), sid);
      return before;
    });

    expect(indexFile(db, corpus.file(path)).status).toBe('raced');
    expect(state()).toEqual({ end: Date.parse(ts(55)), n: 7 });
  });

  it('does not reset when the file changes in place after it was measured as covering', () => {
    const replacement = join(corpus.root, 'replacement.jsonl');
    writeFileSync(replacement, text([...original(), userLine('five', { timestamp: ts(50) })]));
    renameSync(replacement, path);
    const real = neverShrink.storedCoverage;
    vi.spyOn(neverShrink, 'storedCoverage').mockImplementationOnce((d, sid, schema) => {
      // rsync --inplace truncates the file (same inode) after the measurement.
      truncateSync(path, 10);
      return real(d, sid, schema);
    });

    expect(indexFile(db, corpus.file(path)).status).toBe('raced');
    expect(state()).toEqual(full);
    expect(prose()).toEqual(['one', 'two', 'three', 'four']);
  });

  it('drops a replaced deferral once the original file is back as the row recorded it', () => {
    const row = fileRow() as { mtime: number };
    const before = statSync(path);
    const bytes = text(original());
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');

    // The original comes back in place, with the mtime the row has (rsync -a keeps it).
    writeFileSync(path, bytes);
    utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);
    expect(corpus.file(path).mtimeMs).toBe(row.mtime);
    expect(sweep(db)).toMatchObject({ changed: 0 });
    expect(deferrals()).toHaveLength(0);

    corpus.append(path, [userLine('five', { timestamp: ts(50) })]);
    const measure = vi.spyOn(neverShrink, 'measureFile');
    expect(topUp(db, 60_000)).toMatchObject({ indexed: 1, behind: 0 });
    expect(measure).not.toHaveBeenCalled();
    expect(prose()).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('does not let a top-up refill a just-reset session from a smaller file at a new inode', () => {
    const covering = [...original(), userLine('five', { timestamp: ts(50) })];
    const swap = (lines: object[]) => {
      const tmp = join(corpus.root, `swap-${Math.random()}.jsonl`);
      writeFileSync(tmp, text(lines));
      renameSync(tmp, path);
    };
    swap(covering);
    let topped: ReturnType<typeof indexFile> | undefined;

    // The sweep has reset the session (its row is at offset 0 with the inode it measured) and is
    // reading; rsync then swaps in a shorter copy at a new inode, and a top-up runs before the
    // sweep's first batch commits.
    const sweepResult = indexFile(db, corpus.file(path), {
      beforeCommit: () => {
        if (topped) return;
        swap([userLine('short', { timestamp: ts(15) })]);
        topped = indexFile(db, corpus.file(path), { deadline: Date.now() + 60_000 });
      },
    });

    expect(topped).toMatchObject({ status: 'unchanged', complete: false, messagesAdded: 0 });
    expect(sweepResult).toMatchObject({ status: 'indexed', reset: true });
    expect(prose()).toEqual(['one', 'two', 'three', 'four', 'five']);
    // The next sweep measures the smaller file as a replacement and defers it.
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    expect(prose()).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('a top-up does not fail when another writer holds the lock while it drops a restored deferral', () => {
    const before = statSync(path);
    const bytes = text(original());
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    writeFileSync(path, bytes);
    utimesSync(path, before.atimeMs / 1000, before.mtimeMs / 1000);

    const other = openDatabase(join(corpus.dataDir, 'history.db'));
    try {
      other.exec('BEGIN IMMEDIATE');
      expect(() => topUp(db, 50)).not.toThrow();
      other.exec('ROLLBACK');
    } finally {
      other.close();
    }
    expect(deferrals()).toHaveLength(1);
    topUp(db, 1000);
    expect(deferrals()).toHaveLength(0);
  });

  it('rebuild keeps the stored copy over a deferred replaced file, which stays deferred', async () => {
    truncateSync(path, 0);
    corpus.append(path, [userLine('short', { timestamp: ts(15) })]);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const stats = await rebuild(join(corpus.dataDir, 'history.db'));

    expect(stats.replacedSessions).toBe(1);
    db = corpus.open();
    expect(prose()).toEqual(['one', 'two', 'three', 'four']);
    expect(indexFile(db, corpus.file(path)).status).toBe('deferred');
  });
});
