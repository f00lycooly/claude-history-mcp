/**
 * Build a fresh database from the transcripts beside the live one, carry over every
 * session the transcripts no longer have (the archive, with legacy = 2, or 1 when imported
 * from the old index), then swap it in. An archived copy is also kept when the fresh index
 * has less of a session (fewer rows, or an earlier end) and a transcript file of it was not
 * read by the fresh sweep, or was deferred by the old one as replaced by a file with less:
 * the fresh copy is dropped and the old one carried with legacy = 2, so it is never shrunk.
 *
 * The swap uses SQLite's online backup into the live file rather than a rename: servers
 * keep the live file open, and renaming a WAL database under open connections can pair
 * the new file with the old WAL. The backup replaces every page in one write
 * transaction, so a reader sees either the old database or the new one.
 */
import { existsSync, rmSync } from "fs";
import { openDatabase } from "../db/database.js";
import { scopeOf } from "../db/schema.js";
import { covers, storedCoverage } from "./never-shrink.js";
import { acquireLock, releaseLock, sweep, SweepBusyError } from "./sweep.js";
/** Every sessions column but sid (v3: index_rev, context_copied). */
const SESSION_COLUMNS = "id, project, cwd, git_branch, source, is_subagent, parent_session, title, first_prompt, start_time, end_time, message_count, legacy, " +
    "index_rev, context_copied";
/**
 * True when the session had transcript files and the fresh sweep read every one of them (each
 * has a files row under the fresh session): its smaller count is a real result, since a rebuild
 * is how duplicated rows from an older index go away. A file that is on disk but was skipped
 * (a first-file-wins twin that lost the claim) was not read, so it does not count. False when
 * the old session had no files rows (an archived copy): then covers decides. A file the old
 * database deferred as replaced (it now holds less than what was read from it) does not count
 * either: reading it again says nothing about what the session held.
 */
function allRead(oldPaths, freshPaths, replacedPaths) {
    const read = new Set(freshPaths);
    return oldPaths.length > 0 && oldPaths.every((p) => read.has(p) && !replacedPaths.has(p));
}
/** Paths the old database deferred as replaced by a file with less (indexer.ts, deferral records). */
function replacedDeferrals(fresh) {
    const rows = fresh.prepare("SELECT key, value FROM old.meta WHERE key LIKE 'deferred:%'").all();
    const paths = new Set();
    for (const { key, value } of rows) {
        try {
            if (JSON.parse(value)?.replaced === true)
                paths.add(key.slice("deferred:".length));
        }
        catch {
            // A record that does not parse defers nothing.
        }
    }
    return paths;
}
function carryArchive(fresh, oldPath) {
    fresh.prepare("ATTACH DATABASE ? AS old").run(oldPath);
    try {
        const missing = fresh
            .prepare(`SELECT sid FROM old.sessions WHERE id NOT IN (SELECT id FROM main.sessions)`)
            .all();
        let messages = 0;
        const copySession = fresh.prepare(`INSERT INTO main.sessions(${SESSION_COLUMNS}) SELECT ${SESSION_COLUMNS} FROM old.sessions WHERE sid = ?`);
        const oldMessages = fresh.prepare(`SELECT m.seq, m.role, m.ts, m.tools, t.prose, t.tool_input, t.tool_output
       FROM old.messages m JOIN old.message_text t ON t.id = m.id WHERE m.session_sid = ? ORDER BY m.seq`);
        const insertMessage = fresh.prepare("INSERT INTO main.messages(session_sid, seq, role, ts, tools) VALUES (?, ?, ?, ?, ?)");
        const insertText = fresh.prepare("INSERT INTO main.message_text(id, prose, tool_input, tool_output, scope) VALUES (?, ?, ?, ?, ?)");
        // Their lines' uuids, so a transcript that copied those lines does not add them again.
        const copyUuids = fresh.prepare("INSERT OR IGNORE INTO main.line_uuids(uuid, session_sid) SELECT uuid, ? FROM old.line_uuids WHERE session_sid = ?");
        const countUuids = fresh.prepare("SELECT count(*) FROM old.line_uuids WHERE session_sid = ?").pluck();
        let sharedLines = 0;
        const setLegacy = fresh.prepare("UPDATE main.sessions SET legacy = ? WHERE sid = ?");
        const dropMessages = fresh.prepare("DELETE FROM main.messages WHERE session_sid = ?");
        const dropRest = ["line_uuids", "line_uuid_cutoffs", "files"].map((t) => fresh.prepare(`DELETE FROM main.${t} WHERE session_sid = ?`));
        const dropSession = fresh.prepare("DELETE FROM main.sessions WHERE sid = ?");
        const carry = (sid, legacy) => {
            const newSid = Number(copySession.run(sid).lastInsertRowid);
            if (legacy !== undefined)
                setLegacy.run(legacy, newSid);
            sharedLines += countUuids.get(sid) - copyUuids.run(newSid, sid).changes;
            // The FTS scope names the session's id in this database, so each row is rewritten.
            for (const row of oldMessages.all(sid)) {
                const id = insertMessage.run(newSid, row.seq, row.role, row.ts, row.tools).lastInsertRowid;
                insertText.run(id, row.prose, row.tool_input, row.tool_output, scopeOf(newSid, row.role));
                messages++;
            }
        };
        // Sessions both databases have, taken before the carry so carried ones are not checked again.
        const both = fresh
            .prepare(`SELECT o.sid AS oldSid, m.sid AS freshSid FROM old.sessions o JOIN main.sessions m ON m.id = o.id`)
            .all();
        // A carried session is archived (legacy 2, or 1 when imported), so a file found later takes it
        // over only when it covers it.
        const archivedLegacy = (legacy) => (legacy === 1 ? 1 : 2);
        const oldLegacy = fresh.prepare("SELECT legacy FROM old.sessions WHERE sid = ?").pluck();
        for (const { sid } of missing)
            fresh.transaction(() => carry(sid, archivedLegacy(oldLegacy.get(sid))))();
        // The old copy stays when the fresh one has less in it.
        const oldFiles = fresh.prepare("SELECT path FROM old.files WHERE session_sid = ?").pluck();
        const freshFiles = fresh.prepare("SELECT path FROM main.files WHERE session_sid = ?").pluck();
        let replaced = 0;
        const replacedPaths = replacedDeferrals(fresh);
        for (const { oldSid, freshSid } of both) {
            const old = storedCoverage(fresh, oldSid, "old");
            if (covers(old, storedCoverage(fresh, freshSid)))
                continue;
            if (allRead(oldFiles.all(oldSid), freshFiles.all(freshSid), replacedPaths))
                continue;
            fresh.transaction(() => {
                // Lines owned only by the dropped fresh copy are not handed to another session (a known limit,
                // seen only when a fork copied lines that this session alone had read).
                dropMessages.run(freshSid);
                for (const del of dropRest)
                    del.run(freshSid);
                dropSession.run(freshSid);
                carry(oldSid, archivedLegacy(old.legacy));
            })();
            replaced++;
        }
        fresh.transaction(() => {
            fresh.exec("INSERT OR IGNORE INTO main.summaries SELECT * FROM old.summaries");
            fresh.exec(`INSERT OR IGNORE INTO main.knowledge(type, project, session_id, ts, summary, details, tags, related_files)
         SELECT type, project, session_id, ts, summary, details, tags, related_files FROM old.knowledge`);
            fresh.exec("INSERT OR IGNORE INTO main.meta SELECT * FROM old.meta WHERE key LIKE 'legacy_%'");
        })();
        return { sessions: missing.length, messages, sharedLines, replaced };
    }
    finally {
        fresh.exec("DETACH DATABASE old");
    }
}
export async function rebuild(livePath, progress) {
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
        for (const suffix of ["", "-wal", "-shm"])
            rmSync(tempPath + suffix, { force: true });
        const fresh = openDatabase(tempPath, { create: true });
        try {
            progress?.("Indexing every transcript into a fresh database…");
            // An exact tie in the indexing order (line-keys.ts) keeps the owner the live database had.
            const held = live?.prepare("SELECT s.id FROM line_uuids u JOIN sessions s ON s.sid = u.session_sid WHERE u.uuid = ?").pluck();
            const lineHolder = held ? (key) => held.get(key) : undefined;
            const stats = sweep(fresh, { progress, lineHolder });
            const carried = live ? carryArchive(fresh, livePath) : { sessions: 0, messages: 0, sharedLines: 0, replaced: 0 };
            fresh.pragma("wal_checkpoint(TRUNCATE)");
            progress?.("Swapping it in…");
            await fresh.backup(livePath);
            return {
                sweep: stats, carriedSessions: carried.sessions, carriedMessages: carried.messages, carriedSharedLines: carried.sharedLines,
                replacedSessions: carried.replaced,
            };
        }
        finally {
            fresh.close();
            for (const suffix of ["", "-wal", "-shm"])
                rmSync(tempPath + suffix, { force: true });
        }
    }
    finally {
        if (live) {
            releaseLock(live, "sweep");
            live.close();
        }
    }
}
//# sourceMappingURL=rebuild.js.map