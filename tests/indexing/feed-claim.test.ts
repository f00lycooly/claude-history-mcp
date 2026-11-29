import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'fs';
import { join } from 'path';
import { openDatabase } from '../../src/db/database.js';
import type { DB } from '../../src/db/database.js';
import { indexFile } from '../../src/indexing/indexer.js';
import { createCorpus, rolloutMessage, rolloutMeta, type Corpus } from '../helpers/corpus.js';

const U = '66666666-6666-4666-8666-666666666666';
const SESSION = `codex-${U}`;
const DATE = '2026-10-01';

const feedLines = () => [
  { type: 'user', cwd: '/work/app', timestamp: '2026-10-01T09:00:05Z', message: { role: 'user', content: 'feed one' } },
  { type: 'assistant', timestamp: '2026-10-01T09:00:10Z', message: { role: 'assistant', content: 'feed two' } },
];

describe('a Codex session with a feed file and a rollout', () => {
  let corpus: Corpus;
  let db: DB;
  beforeEach(() => {
    corpus = createCorpus();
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
    ).all(SESSION) as { prose: string }[]).map((r) => r.prose);
  const fileCount = () => (db.prepare('SELECT count(*) AS n FROM files').get() as { n: number }).n;

  it('indexes a rollout once its session feed file is gone', () => {
    const feed = corpus.write(corpus.codexPath('-work-app', SESSION), feedLines());
    indexFile(db, corpus.file(feed));
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [
      rolloutMeta(U),
      rolloutMessage('user', 'roll one', { timestamp: '2026-10-01T09:00:05Z' }),
      rolloutMessage('assistant', 'roll two', { timestamp: '2026-10-01T09:00:10Z' }),
    ]);
    expect(indexFile(db, corpus.file(rollout)).status).toBe('unchanged');

    rmSync(feed);
    const result = indexFile(db, corpus.file(rollout));

    expect(result.status).toBe('indexed');
    expect(result.reset).toBe(true);
    expect(prose()).toEqual(['roll one', 'roll two']);
  });

  it('keeps the feed rows when the rollout that could take over holds less', () => {
    const feed = corpus.write(corpus.codexPath('-work-app', SESSION), feedLines());
    indexFile(db, corpus.file(feed));
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [rolloutMeta(U)]);
    rmSync(feed);

    const result = indexFile(db, corpus.file(rollout));

    expect(result.status).toBe('deferred');
    expect(prose()).toEqual(['feed one', 'feed two']);
  });

  it('lets one of two files racing for the claim win and skips the other', () => {
    const feed = corpus.write(corpus.codexPath('-work-app', SESSION), feedLines());
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [
      rolloutMeta(U), rolloutMessage('user', 'roll one', { timestamp: '2026-10-01T09:00:05Z' }),
    ]);
    const other = openDatabase(join(corpus.dataDir, 'history.db'));
    let ran = false;

    const result = indexFile(db, corpus.file(rollout), {
      afterClaim: () => {
        if (ran) return;
        ran = true;
        indexFile(other, corpus.file(feed));
      },
    });
    other.close();

    expect(result.status).toBe('raced');
    expect(fileCount()).toBe(1);
    expect(indexFile(db, corpus.file(rollout)).status).toBe('unchanged');
    expect(prose()).toEqual(['feed one', 'feed two']);
  });

  it('does not let a feed that reappears at the same path feed the session again', () => {
    const feed = corpus.write(corpus.codexPath('-work-app', SESSION), feedLines());
    indexFile(db, corpus.file(feed));
    const rollout = corpus.write(corpus.rolloutPath(DATE, U), [
      rolloutMeta(U),
      rolloutMessage('user', 'roll one', { timestamp: '2026-10-01T09:00:05Z' }),
      rolloutMessage('assistant', 'roll two', { timestamp: '2026-10-01T09:00:10Z' }),
    ]);
    rmSync(feed);
    expect(indexFile(db, corpus.file(rollout)).reset).toBe(true);

    corpus.write(feed, feedLines());
    const result = indexFile(db, corpus.file(feed));

    expect(result.status).toBe('unchanged');
    expect(prose()).toEqual(['roll one', 'roll two']);
    expect(fileCount()).toBe(1);
  });
});
