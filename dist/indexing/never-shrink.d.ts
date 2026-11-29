/**
 * Whether a transcript file holds at least as much as the session already stored, so a
 * session never shrinks because a newly found file has less in it.
 *
 * measureFile is a dry run over a whole file: it counts the rows the indexer would build and
 * the latest row time, without touching the database. It does no uuid dedup, so a keyed line
 * that another session owns still counts; the count can only be too high, never too low. The
 * end time is the latest line time the builder saw (what sessions.end_time stores), which also
 * covers lines merged into an earlier row. Read errors propagate to the caller.
 */
import type { DB } from "../db/database.js";
import type { TranscriptFile } from "../parsers/transcript-files.js";
export interface Coverage {
    count: number;
    /** Latest row time in epoch ms, or null when no row has one. */
    endTime: number | null;
}
export interface StoredCoverage extends Coverage {
    /** 0 live rows, 1 rows imported from the old index, 2 message rows carried by a rebuild. */
    legacy: number;
}
/** True when the candidate has no less time and, unless the stored rows are imported chunks, no fewer rows. */
export declare function covers(stored: StoredCoverage, candidate: Coverage): boolean;
/** Counts the rows a file would produce from offset 0 and finds the latest row time. */
export declare function measureFile(fd: number, file: TranscriptFile): Coverage;
/** The stored session's row count, end time and legacy flag; `schema` names an attached database. */
export declare function storedCoverage(db: DB, sid: number, schema?: string): StoredCoverage;
//# sourceMappingURL=never-shrink.d.ts.map