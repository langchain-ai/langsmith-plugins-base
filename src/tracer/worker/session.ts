import { statSync } from "node:fs";
import type { PluginMetrics } from "../../metrics/models.js";
import { recordPluginMetric } from "../../metrics/upload.js";
import { describe } from "../../utils/errors.js";
import type {
  Bookmark,
  PositionedHookNote,
  ReadLine,
  ReadNewLines,
  SessionSnapshot,
  Log,
  WorkerSession,
} from "../types.js";
import { QUIET_SESSION_FORGET_MS, SESSION_END_EVENT } from "../constants.js";

const fileSize = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

function sessionTranscripts(session: WorkerSession): string[] {
  return [...new Set([...Object.keys(session.bookmarks), ...session.builder.transcripts()])];
}

function addKnownTranscripts(session: WorkerSession, sizes: Record<string, number>): void {
  for (const path of sessionTranscripts(session)) sizes[path] ??= fileSize(path);
}

export function positionNote(session: WorkerSession, note: PositionedHookNote): PositionedHookNote {
  const transcriptSizes = { ...note.transcriptSizes };
  addKnownTranscripts(session, transcriptSizes);
  return { ...note, transcriptSizes };
}

function noteReached(session: WorkerSession, note: PositionedHookNote): boolean {
  return Object.entries(note.transcriptSizes).every(
    ([path, size]) => (session.bookmarks[path]?.offset ?? 0) >= size,
  );
}

function deliverReadyNotes(session: WorkerSession, log: Log, metrics?: PluginMetrics): boolean {
  let delivered = false;
  for (let note = session.pendingNotes[0]; note !== undefined; note = session.pendingNotes[0]) {
    addKnownTranscripts(session, note.transcriptSizes);
    if (!noteReached(session, note)) break;
    session.pendingNotes.shift();
    delivered = true;
    if (note.event === SESSION_END_EVENT) session.ended = true;
    session.writer = note.writer;
    try {
      session.builder.receiveNote(note);
    } catch (error) {
      recordPluginMetric(metrics, "local_errors", { result: "hook" });
      log(`could not apply ${note.event} for ${session.sessionId}: ${describe(error)}`);
    }
  }
  return delivered;
}

function readLimit(session: WorkerSession, path: string): number {
  return session.pendingNotes[0]?.transcriptSizes[path] ?? Infinity;
}

function reachNoteAt(session: WorkerSession, path: string, offset: number): void {
  const sizes = session.pendingNotes[0]?.transcriptSizes;
  const size = sizes?.[path];
  if (sizes !== undefined && size !== undefined && size > offset) sizes[path] = offset;
}

function deliverLine(session: WorkerSession, bookmark: Bookmark, read: ReadLine, log: Log): void {
  try {
    session.builder.readLine(bookmark.path, read.line);
  } catch (error) {
    log(`could not trace a line in ${bookmark.path}: ${describe(error)}`);
  }
  bookmark.offset = read.end;
  const id = session.builder.lineId(read.line);
  if (id !== undefined) bookmark.lastLineId = id;
}

function moveBookmark(bookmark: Bookmark, to: Bookmark): void {
  bookmark.offset = to.offset;
  if (to.lastLineId === undefined) delete bookmark.lastLineId;
  else bookmark.lastLineId = to.lastLineId;
}

function readTranscript(
  session: WorkerSession,
  path: string,
  readNewLines: ReadNewLines,
  log: Log,
  metrics?: PluginMetrics,
): boolean {
  const bookmark = (session.bookmarks[path] ??= { path, offset: 0 });
  const readFrom = { ...bookmark };
  const lines = readNewLines(bookmark, session.builder.lineId, log);
  const readTo = { ...bookmark };
  moveBookmark(bookmark, readFrom);
  let advanced = false;
  for (const read of lines) {
    if (read.end > readLimit(session, path)) {
      reachNoteAt(session, path, bookmark.offset);
      deliverReadyNotes(session, log, metrics);
      if (read.end > readLimit(session, path)) return advanced;
    }
    deliverLine(session, bookmark, read, log);
    advanced = true;
  }
  if (readTo.offset > bookmark.offset) moveBookmark(bookmark, readTo);
  return advanced;
}

function settleUnreachableNote(session: WorkerSession): boolean {
  const sizes = session.pendingNotes[0]?.transcriptSizes ?? {};
  let settled = false;
  for (const [path, size] of Object.entries(sizes)) {
    const offset = session.bookmarks[path]?.offset ?? 0;
    if (offset >= size || fileSize(path) >= size) continue;
    sizes[path] = offset;
    settled = true;
  }
  return settled;
}

export function readPass(
  session: WorkerSession,
  readNewLines: ReadNewLines,
  log: Log,
  paused: () => boolean,
  takeNotes: () => void,
  metrics?: PluginMetrics,
): boolean {
  let progressed = false;
  for (;;) {
    if (paused()) return progressed;
    takeNotes();
    let advanced = deliverReadyNotes(session, log, metrics);
    for (const path of sessionTranscripts(session))
      advanced = readTranscript(session, path, readNewLines, log, metrics) || advanced;
    if (!advanced) advanced = settleUnreachableNote(session);
    if (!advanced) return progressed;
    progressed = true;
  }
}

export function snapshotOf({ builder, ...saved }: WorkerSession): SessionSnapshot {
  return { ...saved, builderState: builder.state() };
}

export const isIdle = (session: WorkerSession) =>
  session.pendingNotes.length === 0 && !session.builder.turnOpen();

export const canForget = (session: WorkerSession) =>
  (session.ended && session.pendingNotes.length === 0) ||
  Date.now() - session.lastNoteAt >= QUIET_SESSION_FORGET_MS;
