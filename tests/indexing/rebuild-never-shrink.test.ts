import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync, utimesSync } from 'fs';
import { join } from 'path';
import type { DB } from '../../src/db/database.js';
import { runCommand } from '../../src/cli/commands.js';
import { indexFile } from '../../src/indexing/indexer.js';
import { rebuild } from '../../src/indexing/rebuild.js';
import { sweep } from '../../src/indexing/sweep.js';
import { assistantText, createCorpus, rolloutMessage, rolloutMeta, userLine, type Corpus } from '../helpers/corpus.js';

const U = '77777777-7777-4777-8777-777777777777';
const SESSION = `codex-${U}`;
const DATE = '2026-10-01';

const feedLines = () => [
  { type: 'user', cwd: '/work/app', timestamp: '2026-10-01T09:00:05Z', message: { role: 'user', content: 'feed one' } },
  { type: 'assistant', timestamp: '2026-10-01T09:00:10Z', message: { role: 'assistant', content: 'feed two' } },
  { type: 'user', timestamp: '2026-10-01T09:00:15Z', message: { role: 'user', content: 'feed three' } },
];

describe('rebuild with a session whose fresh copy has less', () => {
  let corpus: Corpus;
  let db: DB;
  let livePath: string;
  let feed: string;
  beforeEach(() => {
    corpus = createCorpus();
    livePath = join(corpus.dataDir, 'history.db');
    db = corpus.open();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    feed = corpus.write(corpus.codexPath('-work-app', SESSION), feedLines());
    indexFile(db, corpus.file(feed));
    rmSync(feed);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    corpus.cleanup();
  });

  const session = () => db.prepare('SELECT sid, legacy FROM sessions WHERE id = ?').get(SESSION) as { sid: number; legacy: number };
  const prose = () =>
    (db.prepare(
      `SELECT t.prose AS prose FROM messages m JOIN message_text t ON t.id = m.id JOIN sessions s ON s.sid = m.session_sid
       WHERE s.id = ? ORDER BY m.seq`,
    ).all(SESSION) as { prose: string }[]).map((r) => r.prose);

  it('keeps an archived feed over a same-id rollout with less', async () => {
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);

    const stats = await rebuild(livePath);

    expect(stats.replacedSessions).toBe(1);
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
    expect(session().legacy).toBe(2);
    expect((db.prepare('SELECT count(*) AS n FROM files WHERE session_sid = ?').get(session().sid) as { n: number }).n).toBe(0);
    expect(indexFile(db, corpus.file(rollout)).status).toBe('deferred');

    // status counts a carried session as archived
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCommand('status', ['--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0])).archivedSessions).toBe(1);
  });

  it('takes the fresh copy when it covers the old one', async () => {
    corpus.write(corpus.rolloutPath(DATE, U), [
      rolloutMeta(U),
      rolloutMessage('user', 'roll one', { timestamp: '2026-10-01T09:00:05Z' }),
      rolloutMessage('assistant', 'roll two', { timestamp: '2026-10-01T09:00:10Z' }),
      rolloutMessage('user', 'roll three', { timestamp: '2026-10-01T09:00:15Z' }),
    ]);

    const stats = await rebuild(livePath);

    expect(stats.replacedSessions).toBe(0);
    expect(prose()).toEqual(['roll one', 'roll two', 'roll three']);
    expect(session().legacy).toBe(0);
  });

  it('keeps the feed when a newer header-only rollout won the claim and the feed is still on disk', async () => {
    corpus.write(feed, feedLines());
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);
    const later = new Date(Date.now() + 60_000);
    utimesSync(rollout, later, later);

    const stats = await rebuild(livePath);

    expect(stats.replacedSessions).toBe(1);
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
    expect(session().legacy).toBe(2);
    // The feed covers the session, so it may take it over from the archived copy.
    const result = indexFile(db, corpus.file(feed));
    expect(result.status).toBe('indexed');
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
    expect(session().legacy).toBe(0);
  });

  it('keeps legacy 1 on a carried imported session', async () => {
    db.prepare('UPDATE sessions SET legacy = 1').run();
    corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);

    const stats = await rebuild(livePath);

    expect(stats.replacedSessions).toBe(1);
    expect(session().legacy).toBe(1);
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
  });

  it('names the deferred files and the replaced sessions in the human output', async () => {
    corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(await runCommand('rebuild', [])).toBe(0);
    expect(String(log.mock.calls[0][0])).toContain(', and the archived copy of 1 sessions whose fresh copy had less.');
    expect(await runCommand('sweep', [])).toBe(0);
    expect(String(log.mock.calls[1][0])).toContain(', 1 deferred as they hold less than the session they would replace');
  });

  it('carries a session whose transcript is gone as legacy 2 and keeps it over two rebuilds', async () => {
    const first = await rebuild(livePath);
    expect(first.carriedSessions).toBe(1);
    expect(session().legacy).toBe(2);

    await rebuild(livePath);

    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
    expect(session().legacy).toBe(2);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCommand('status', ['--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls[0][0])).archivedSessions).toBe(1);
  });

  it('keeps a carried feed when a header-only rollout appears and a second rebuild runs', async () => {
    await rebuild(livePath);
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);

    expect(indexFile(db, corpus.file(rollout)).status).toBe('deferred');
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);

    await rebuild(livePath);

    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
  });

  it('treats a session with messages and no files row as archived (a database carried before legacy 2)', async () => {
    await rebuild(livePath);
    // What an earlier rebuild left: the carried copy kept legacy 0.
    db.prepare('UPDATE sessions SET legacy = 0').run();
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);

    expect(indexFile(db, corpus.file(rollout)).status).toBe('deferred');
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);

    const stats = await rebuild(livePath);

    expect(stats.replacedSessions).toBe(1);
    expect(prose()).toEqual(['feed one', 'feed two', 'feed three']);
  });
});

describe('rebuild with a Claude session whose transcript is gone', () => {
  const C = '55555555-5555-4555-8555-555555555555';
  let corpus: Corpus;
  let db: DB;
  let livePath: string;
  beforeEach(() => {
    corpus = createCorpus();
    livePath = join(corpus.dataDir, 'history.db');
    db = corpus.open();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    corpus.cleanup();
  });

  const prose = () =>
    (db.prepare(
      `SELECT t.prose AS prose FROM messages m JOIN message_text t ON t.id = m.id JOIN sessions s ON s.sid = m.session_sid
       WHERE s.id = ? ORDER BY m.seq`,
    ).all(C) as { prose: string }[]).map((r) => r.prose);

  it('does not add or lose rows when a shorter same-id file appears after a rebuild carried it', async () => {
    const path = corpus.write(corpus.sessionPath('-work-app', C), [
      userLine('one', { sessionId: C, timestamp: '2026-10-01T09:00:05Z' }),
      assistantText('two', { sessionId: C, timestamp: '2026-10-01T09:00:10Z' }),
      userLine('three', { sessionId: C, timestamp: '2026-10-01T09:00:15Z' }),
      assistantText('four', { sessionId: C, timestamp: '2026-10-01T09:00:20Z' }),
    ]);
    sweep(db);
    rmSync(path);
    await rebuild(livePath);

    corpus.write(corpus.sessionPath('-work-app', C), [userLine('one', { sessionId: C, timestamp: '2026-10-01T09:00:05Z' })]);
    expect(sweep(db)).toMatchObject({ deferred: 1, indexed: 0 });
    expect(prose()).toEqual(['one', 'two', 'three', 'four']);

    await rebuild(livePath);

    expect(prose()).toEqual(['one', 'two', 'three', 'four']);
  });
});
