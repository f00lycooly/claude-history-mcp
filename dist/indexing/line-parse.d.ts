import type { TranscriptFormat } from "../formats/types.js";
/** Lines this long are parsed only when their format says they look like a message (skips API dumps). */
export declare const BIG_LINE: number;
/**
 * Parses one transcript line. Null for a malformed line, a line that is not a JSON object, or a
 * line of BIG_LINE bytes or more whose head the format does not recognise as a message.
 */
export declare function parseLine(line: Buffer, format: TranscriptFormat): Record<string, unknown> | null;
//# sourceMappingURL=line-parse.d.ts.map