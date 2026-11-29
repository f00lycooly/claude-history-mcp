/**
 * Build a fresh database from the transcripts beside the live one, carry over every
 * session the transcripts no longer have (the archive), then swap it in. An archived copy is
 * also kept when the fresh index has less of a session (fewer rows, or an earlier end) and a
 * transcript file of it is gone: the fresh copy is dropped and the old one carried with
 * legacy = 2, so it is never shrunk.
 *
 * The swap uses SQLite's online backup into the live file rather than a rename: servers
 * keep the live file open, and renaming a WAL database under open connections can pair
 * the new file with the old WAL. The backup replaces every page in one write
 * transaction, so a reader sees either the old database or the new one.
 */

import { existsSync, rmSync } from "fs";
import { openDatabase, type DB } from "../db/database.js";
import { scopeOf } from "../db/schema.js";
import { covers, storedCoverage } from "./never-shrink.js";
import { acquireLock, releaseLock, sweep, SweepBusyError, type SweepStats } from "./sweep.js";

export interface RebuildStats {
  sweep: SweepStats;
  /** Sessions copied from the old database because no transcript has them any more. */
  carriedSessions: number;
  carriedMessages: number;
  /**
   * Lines of carried sessions (by uuid) that a re-read session holds too: a fork whose original
   * transcript is gone. The carried rows keep them, so these lines are stored twice.
   */
  carriedSharedLines: number;
  /** Sessions in both databases whose fresh copy did not cover the old one, so the old copy was carried instead. */
  replacedSessions: number;
}

/** Every sessions column but sid (v3: index_rev, context_copied). */
const SESSION_COLUMNS =
  "id, project, cwd, git_branch, source, is_subagent, parent_session, title, first_prompt, start_time, end_time, message_count, legacy, " +
  "index_rev, context_copied";

/**
 * True when the session had transcript files and every one is still there: the fresh sweep read
 * all of them, so its smaller count is a real result (a rebuild is how duplicated rows from an
 * older index go away), not a loss. A session with no file, or a file gone, is not covered by it.
 */
function stillOnDisk(paths: string[]): boolean {
  return paths.length > 0 && paths.every((p) => existsSync(p));
}

function carryArchive(
  fresh: DB, oldPath: string
): { sessions: number; messages: number; sharedLines: number; replaced: number } {
  fresh.prepare("ATTACH DATABASE ? AS old").run(oldPath);
  try {
    const missing = fresh
      .prepare(`SELECT sid FROM old.sessions WHERE id NOT IN (SELECT id FROM main.sessions)`)
      .all() as Array<{ sid: number }>;
    let messages = 0;
    const copySession = fresh.prepare(
      `INSERT INTO main.sessions(${SESSION_COLUMNS}) SELECT ${SESSION_COLUMNS} FROM old.sessions WHERE sid = ?`
    );
    const oldMessages = fresh.prepare(
      `SELECT m.seq, m.role, m.ts, m.tools, t.prose, t.tool_input, t.tool_output
       FROM old.messages m JOIN old.message_text t ON t.id = m.id WHERE m.session_sid = ? ORDER BY m.seq`
    );
    const insertMessage = fresh.prepare("INSERT INTO main.messages(session_sid, seq, role, ts, tools) VALUES (?, ?, ?, ?, ?)");
    const insertText = fresh.prepare(
      "INSERT INTO main.message_text(id, prose, tool_input, tool_output, scope) VALUES (?, ?, ?, ?, ?)"
    );
    // Their lines' uuids, so a transcript that copied those lines does not add them again.
    const copyUuids = fresh.prepare(
      "INSERT OR IGNORE INTO main.line_uuids(uuid, session_sid) SELECT uuid, ? FROM old.line_uuids WHERE session_sid = ?"
    );
    const countUuids = fresh.prepare("SELECT count(*) FROM old.line_uuids WHERE session_sid = ?").pluck();
    let sharedLines = 0;
    const carry = (sid: number, legacy?: number): void => {
      const newSid = Number(copySession.run(sid).lastInsertRowid);
      if (legacy !== undefined) fresh.prepare("UPDATE main.sessions SET legacy = ? WHERE sid = ?").run(legacy, newSid);
      sharedLines += (countUuids.get(sid) as number) - copyUuids.run(newSid, sid).changes;
      // The FTS scope names the session's id in this database, so each row is rewritten.
      for (const row of oldMessages.all(sid) as Array<{
        seq: number; role: string; ts: number | null; tools: string; prose: string; tool_input: string; tool_output: string;
      }>) {
        const id = insertMessage.run(newSid, row.seq, row.role, row.ts, row.tools).lastInsertRowid;
        insertText.run(id, row.prose, row.tool_input, row.tool_output, scopeOf(newSid, row.role));
        messages++;
      }
    };
    for (const { sid } of missing) fresh.transaction(() => carry(sid))();
    // A session both databases have: the old copy stays when the fresh one has less in it.
    const both = fresh
      .prepare(`SELECT o.sid AS oldSid, m.sid AS freshSid FROM old.sessions o JOIN main.sessions m ON m.id = o.id`)
      .all() as Array<{ oldSid: number; freshSid: number }>;
    const oldFiles = fresh.prepare("SELECT path FROM old.files WHERE session_sid = ?").pluck();
    let replaced = 0;
    for (const { oldSid, freshSid } of both) {
      const old = storedCoverage(fresh, oldSid, "old");
      if (covers(old, storedCoverage(fresh, freshSid)) || stillOnDisk(oldFiles.all(oldSid) as string[])) continue;
      fresh.transaction(() => {
        fresh.prepare("DELETE FROM main.messages WHERE session_sid = ?").run(freshSid);
        for (const table of ["line_uuids", "line_uuid_cutoffs", "files"]) {
          fresh.prepare(`DELETE FROM main.${table} WHERE session_sid = ?`).run(freshSid);
        }
        fresh.prepare("DELETE FROM main.sessions WHERE sid = ?").run(freshSid);
        carry(oldSid, old.legacy === 1 ? 1 : 2);
      })();
      replaced++;
    }
    fresh.transaction(() => {
      fresh.exec("INSERT OR IGNORE INTO main.summaries SELECT * FROM old.summaries");
      fresh.exec(
        `INSERT OR IGNORE INTO main.knowledge(type, project, session_id, ts, summary, details, tags, related_files)
         SELECT type, project, session_id, ts, summary, details, tags, related_files FROM old.knowledge`
      );
      fresh.exec("INSERT OR IGNORE INTO main.meta SELECT * FROM old.meta WHERE key LIKE 'legacy_%'");
    })();
    return { sessions: missing.length, messages, sharedLines, replaced };
  } finally {
    fresh.exec("DETACH DATABASE old");
  }
}

export async function rebuild(livePath: string, progress?: (line: string) => void): Promise<RebuildStats> {
  const tempPath = `${livePath}.rebuild`;
  const live = existsSync(livePath) ? openDatabase(livePath) : null;
  if (live) {
    const holder = acquireLock(live, "sweep");
    if (holder) {
      live.close();
      throw new SweepBusyError(holder);
    }
  }
  try {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(tempPath + suffix, { force: true });
    const fresh = openDatabase(tempPath, { create: true });
    try {
      progress?.("Indexing every transcript into a fresh database…");
      // An exact tie in the indexing order (line-keys.ts) keeps the owner the live database had.
      const held = live?.prepare("SELECT s.id FROM line_uuids u JOIN sessions s ON s.sid = u.session_sid WHERE u.uuid = ?").pluck();
      const lineHolder = held ? (key: Buffer) => held.get(key) as string | undefined : undefined;
      const stats = sweep(fresh, { progress, lineHolder });
      const carried = live ? carryArchive(fresh, livePath) : { sessions: 0, messages: 0, sharedLines: 0, replaced: 0 };
      fresh.pragma("wal_checkpoint(TRUNCATE)");
      progress?.("Swapping it in…");
      await fresh.backup(livePath);
      return {
        sweep: stats, carriedSessions: carried.sessions, carriedMessages: carried.messages, carriedSharedLines: carried.sharedLines,
        replacedSessions: carried.replaced,
      };
    } finally {
      fresh.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(tempPath + suffix, { force: true });
    }
  } finally {
    if (live) {
      releaseLock(live, "sweep");
      live.close();
    }
  }
}
