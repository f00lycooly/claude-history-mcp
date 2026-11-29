import type { TranscriptFormat } from "../formats/types.js";

/** Lines this long are parsed only when their format says they look like a message (skips API dumps). */
export const BIG_LINE = 256 << 10;

/**
 * Parses one transcript line. Null for a malformed line, a line that is not a JSON object, or a
 * line of BIG_LINE bytes or more whose head the format does not recognise as a message.
 */
export function parseLine(line: Buffer, format: TranscriptFormat): Record<string, unknown> | null {
  if (line.length >= BIG_LINE && !format.isMessageLine(line.subarray(0, 2048).toString("utf8"))) return null;
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8"));
  } catch {
    return null;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
