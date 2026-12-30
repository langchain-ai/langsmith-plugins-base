import { closeSync, existsSync, fstatSync, openSync } from "node:fs";
import type { PluginMetrics } from "../../metrics/models.js";
import { recordPluginMetric } from "../../metrics/upload.js";
import type { Bookmark, ReadLine, LineIdReader, TranscriptRead } from "../types.js";
import { recoverBookmark } from "./bookmark.js";
import { parseLine, scanLines } from "./lines.js";
import { READ_CHUNK_BYTES } from "../constants.js";

const checked = new WeakMap<Bookmark, { ino: bigint; reportedThrough: number }>();

export function readNewLines(
  bookmark: Bookmark,
  lineId: LineIdReader,
  metrics?: PluginMetrics,
): TranscriptRead {
  const lines: ReadLine[] = [];
  const notices: string[] = [];
  if (!existsSync(bookmark.path)) return { lines, notices, reachedEnd: true };
  const file = openSync(bookmark.path, "r");
  try {
    const { size: bigSize, ino } = fstatSync(file, { bigint: true });
    const size = Number(bigSize);
    const previous = checked.get(bookmark);
    const replaced = previous?.ino !== ino || size < bookmark.offset;
    const state = replaced ? { ino, reportedThrough: 0 } : previous;
    if (replaced || ino === 0n) recoverBookmark(file, size, bookmark, lineId, notices);
    if (notices.length || size < state.reportedThrough) state.reportedThrough = 0;
    checked.set(bookmark, state);
    const start = bookmark.offset;
    let reachedEnd = true;
    bookmark.offset = scanLines(file, start, size, (text, end) => {
      const line = parseLine(text);
      if (line !== undefined) {
        lines.push({ line, end });
        const id = lineId(line);
        if (id !== undefined) bookmark.lastLineId = id;
      } else if (text.toString("utf8").trim() !== "") {
        if (metrics?.enabled && end > state.reportedThrough) {
          recordPluginMetric(metrics, "local_errors", { result: "transcript" });
          state.reportedThrough = end;
        }
        notices.push(`skipped an unreadable line ending at byte ${end} of ${bookmark.path}`);
      }
      reachedEnd = end - start < READ_CHUNK_BYTES;
      return !reachedEnd;
    });
    return { lines, notices, reachedEnd };
  } finally {
    closeSync(file);
  }
}
