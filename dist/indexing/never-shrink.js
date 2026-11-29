/**
 * Whether a transcript file holds at least as much as the session already stored, so a
 * session never shrinks because a newly found file has less in it.
 *
 * measureFile is a dry run over a whole file: it counts the rows the indexer would build and
 * the latest row time, without touching the database. It does no uuid dedup, so a keyed line
 * that another session owns still counts; the count can only be too high, never too low.
 */
import { formatOf } from "../formats/registry.js";
import { RowBuilder, parsePendingTools } from "./indexer.js";
import { readLines } from "./line-reader.js";
import { parseLine } from "./line-parse.js";
const BATCH_BYTES = 4 << 20;
/** True when the candidate has no less time and, unless the stored rows are imported chunks, no fewer rows. */
export function covers(stored, candidate) {
    const timeHolds = stored.endTime === null || (candidate.endTime !== null && candidate.endTime >= stored.endTime);
    const countHolds = stored.legacy === 1 || candidate.count >= stored.count;
    return timeHolds && countHolds;
}
/** Counts the rows a file would produce from offset 0 and finds the latest row time. */
export function measureFile(fd, file) {
    const format = formatOf(file.format);
    const tr = format.translator(file, false);
    const builder = new RowBuilder(null, 0, false, parsePendingTools(undefined));
    let count = 0;
    let endTime = null;
    const tally = (rows) => {
        for (const r of rows) {
            count++;
            if (r.ts !== null && (endTime === null || r.ts > endTime))
                endTime = r.ts;
        }
    };
    let offset = 0;
    for (;;) {
        const batch = readLines(fd, offset, BATCH_BYTES);
        if (batch.end === offset)
            break;
        batch.lines.forEach((line, i) => {
            const obj = parseLine(line, format);
            if (!obj)
                return;
            for (const l of tr.translate(obj, batch.starts[i]))
                builder.addLine(l);
        });
        // Finished rows are tallied as they close; the open tail stays in the builder for later lines.
        tally(builder.finished.splice(0).filter((r) => r.dirty));
        offset = batch.end;
    }
    if (builder.pending?.dirty)
        tally([builder.pending]);
    return { count, endTime };
}
/** The stored session's row count, end time and legacy flag. */
export function storedCoverage(db, sid) {
    const n = db.prepare("SELECT count(*) AS n FROM messages WHERE session_sid = ?").get(sid).n;
    const s = db.prepare("SELECT end_time, legacy FROM sessions WHERE sid = ?").get(sid);
    return { count: n, endTime: s?.end_time ?? null, legacy: s?.legacy ?? 0 };
}
//# sourceMappingURL=never-shrink.js.map