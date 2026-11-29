import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync, utimesSync } from 'fs';
import { join } from 'path';
import type { DB } from '../../src/db/database.js';
import { runCommand } from '../../src/cli/commands.js';
import { indexFile } from '../../src/indexing/indexer.js';
import { rebuild } from '../../src/indexing/rebuild.js';
import { createCorpus, rolloutMessage, rolloutMeta, type Corpus } from '../helpers/corpus.js';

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
});
