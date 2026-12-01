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
import { type SweepStats } from "./sweep.js";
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
export declare function rebuild(livePath: string, progress?: (line: string) => void): Promise<RebuildStats>;
//# sourceMappingURL=rebuild.d.ts.map