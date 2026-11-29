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
import { formatOf } from "../formats/registry.js";
import type { TranscriptFile } from "../parsers/transcript-files.js";
import { RowBuilder, parsePendingTools } from "./indexer.js";
import { readLines } from "./line-reader.js";
import { parseLine } from "./line-parse.js";

const BATCH_BYTES = 4 << 20;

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
export function covers(stored: StoredCoverage, candidate: Coverage): boolean {
  const timeHolds = stored.endTime === null || (candidate.endTime !== null && candidate.endTime >= stored.endTime);
  const countHolds = stored.legacy === 1 || candidate.count >= stored.count;
  return timeHolds && countHolds;
}

/** Counts the rows a file would produce from offset 0 and finds the latest row time. */
export function measureFile(fd: number, file: TranscriptFile): Coverage {
  const format = formatOf(file.format);
  const tr = format.translator(file, false);
  const builder = new RowBuilder(null, 0, false, parsePendingTools(undefined));
  let count = 0;
  let offset = 0;
  for (;;) {
    const batch = readLines(fd, offset, BATCH_BYTES);
    if (batch.end === offset) break;
    batch.lines.forEach((line, i) => {
      const obj = parseLine(line, format);
      if (!obj) return;
      for (const l of tr.translate(obj, batch.starts[i])) builder.addLine(l);
    });
    // Finished rows are tallied as they close; the open tail stays in the builder for later lines.
    count += builder.finished.splice(0).filter((r) => r.dirty).length;
    offset = batch.end;
  }
  if (builder.pending?.dirty) count++;
  return { count, endTime: builder.update.maxTs };
}

/** The stored session's row count, end time and legacy flag; `schema` names an attached database. */
export function storedCoverage(db: DB, sid: number, schema = "main"): StoredCoverage {
  const n = (db.prepare(`SELECT count(*) AS n FROM ${schema}.messages WHERE session_sid = ?`).get(sid) as { n: number }).n;
  const s = db.prepare(`SELECT end_time, legacy FROM ${schema}.sessions WHERE sid = ?`).get(sid) as
    { end_time: number | null; legacy: number } | undefined;
  return { count: n, endTime: s?.end_time ?? null, legacy: s?.legacy ?? 0 };
}
