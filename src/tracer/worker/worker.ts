import {
  appendFileSync,
  existsSync,
  mkdirSync,
  statSync,
  truncateSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { basename } from "node:path";
import { recordPluginMetric } from "../../metrics/upload.js";
import { describe } from "../../utils/errors.js";
import { WORKER_LOG_MAX_BYTES } from "../../plugin/constants.js";
import {
  TRACER_FOLDER_MODE,
  SNAPSHOT_VERSION,
  ABANDONED_EXIT_MS,
  IDLE_EXIT_MS,
  READ_DEBOUNCE_MS,
  TICK_MS,
  UNREAD_NOTES,
  WORKER_RESUMED_LOG,
  WORKER_STARTED_LOG,
  WORKER_STOPPED_LOG,
} from "../constants.js";
import type {
  PositionedHookNote,
  SessionSnapshot,
  TracerSnapshot,
  UploadQueue,
  WorkerOptions,
  StopWorkerRequest,
  WorkerSession,
} from "../types.js";
import { refreshLock, releaseLock, takeLock, takeLockFromOlder } from "./lock.js";
import { NotesFollower } from "../notes/notes.js";
import { withCredentials } from "./credentials.js";
import type { LangSmithUploadWriterOptions } from "../../tracing/upload/models.js";
import { canForget, isIdle, positionNote, readPass, snapshotOf } from "./session.js";

class TracerWorker {
  private readonly sessions = new Map<string, WorkerSession>();
  private readonly writersWithKeys = new WeakMap<
    LangSmithUploadWriterOptions,
    LangSmithUploadWriterOptions
  >();
  private readonly scheduled = new Set<string>();
  private readonly waitingForUploads = new Set<string>();
  private readonly queue: UploadQueue;
  private readonly notes: NotesFollower;
  private saved: TracerSnapshot = { version: SNAPSHOT_VERSION, sessions: {} };
  private unsaved = false;
  private lastActivity = Date.now();
  private stopRequested = false;
  private ticker: NodeJS.Timeout | undefined;
  private watcher: FSWatcher | undefined;
  private stop: () => void = () => undefined;
  readonly stopped = new Promise<void>((resolve) => (this.stop = resolve));

  constructor(private readonly options: WorkerOptions) {
    this.queue = options.createQueue(this.log);
    this.notes = new NotesFollower(options.paths.notes, (line) => this.receiveLine(line));
  }

  readonly log = (line: string): void => {
    try {
      appendFileSync(this.options.paths.log, `${new Date().toISOString()} ${line}\n`);
    } catch {}
  };

  private attempt(failure: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      this.log(`${failure}: ${describe(error)}`);
    }
  }

  start(): void {
    this.attempt("could not trim the log", () => {
      const size = statSync(this.options.paths.log, { throwIfNoEntry: false })?.size ?? 0;
      if (size > WORKER_LOG_MAX_BYTES) truncateSync(this.options.paths.log);
    });
    this.log(`${WORKER_STARTED_LOG} ${process.pid}`);
    this.attempt("could not upgrade older state", () => this.options.upgradeState(this.log));
    this.attempt("could not load the snapshot", () => {
      this.saved = this.options.snapshots.load() ?? this.saved;
    });
    for (const snapshot of Object.values(this.saved.sessions)) {
      this.sessions.set(snapshot.sessionId, this.createSession(snapshot));
      this.scheduleRead(snapshot.sessionId);
    }
    this.notes.resume(this.saved.notes ?? UNREAD_NOTES);
    this.takeNotes();
    const notesName = basename(this.options.paths.notes);
    this.watcher = watch(this.options.paths.folder, (_event, name) => {
      if (name === null || name === notesName) this.takeNotes();
    });
    this.watcher.on("error", (error) => this.log(`stopped watching notes: ${describe(error)}`));
    this.ticker = setInterval(() => this.tick(), TICK_MS);
  }

  private withKeys(writer: LangSmithUploadWriterOptions): LangSmithUploadWriterOptions {
    const known = this.writersWithKeys.get(writer);
    if (known !== undefined) return known;
    const keyed = withCredentials(writer, this.options.credentials);
    this.writersWithKeys.set(writer, keyed);
    return keyed;
  }

  private createSession({ builderState, ...saved }: SessionSnapshot): WorkerSession {
    const session: WorkerSession = {
      ...saved,
      lastNoteAt: saved.lastNoteAt ?? Date.now(),
      builder: this.options.createBuilder({
        sessionId: saved.sessionId,
        savedState: builderState,
        tracingMode: saved.tracingMode,
        sink: {
          post: (run) => this.queue.post(session.sessionId, this.withKeys(session.writer), run),
          patch: (patch) =>
            this.queue.patch(session.sessionId, this.withKeys(session.writer), patch),
        },
      }),
    };
    return session;
  }

  private receive(note: PositionedHookNote): void {
    this.lastActivity = Date.now();
    const parked = this.saved.parked?.[note.sessionId];
    delete this.saved.parked?.[note.sessionId];
    const session =
      this.sessions.get(note.sessionId) ??
      this.createSession({
        sessionId: note.sessionId,
        integration: note.integration,
        writer: note.writer,
        tracingMode: note.tracingMode,
        bookmarks: parked ?? {},
        pendingNotes: [],
        builderState: undefined,
        ended: false,
      });
    this.sessions.set(session.sessionId, session);
    session.integration = note.integration;
    session.ended = false;
    session.lastNoteAt = this.lastActivity;
    if (note.transcriptPath !== undefined)
      session.bookmarks[note.transcriptPath] ??= { path: note.transcriptPath, offset: 0 };
    session.pendingNotes.push(positionNote(session, note));
    this.scheduleRead(session.sessionId);
  }

  private receiveLine(text: string): void {
    this.unsaved = true;
    try {
      const note = JSON.parse(text) as PositionedHookNote | StopWorkerRequest;
      if ("stopWorker" in note) {
        this.log(`stopping for a newer worker ${note.version}`);
        this.stopRequested = true;
        return;
      }
      if (typeof note.sessionId !== "string") throw new Error("the note has no session id");
      this.receive(note);
    } catch (error) {
      recordPluginMetric(this.options.metrics, "local_errors", { result: "hook" });
      this.log(`skipped a bad hook note: ${describe(error)}`);
    }
  }

  private scheduleRead(sessionId: string): void {
    if (this.scheduled.has(sessionId)) return;
    this.scheduled.add(sessionId);
    setTimeout(() => {
      this.scheduled.delete(sessionId);
      this.read(sessionId);
    }, READ_DEBOUNCE_MS);
  }

  private read(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return;
    this.attempt(`read failed for ${sessionId}`, () => {
      const paused = () => this.queue.full();
      if (
        readPass(
          session,
          this.options.readNewLines,
          this.log,
          paused,
          () => this.takeNotes(),
          this.options.metrics,
        )
      ) {
        this.lastActivity = Date.now();
        this.unsaved = true;
      }
      if (this.queue.full()) this.waitingForUploads.add(sessionId);
      this.queue.flush();
    });
  }

  private takeNotes(): void {
    this.attempt("could not take the notes", () => this.notes.take());
  }

  private saveSnapshot(): void {
    if (!this.unsaved || this.notes.rotating()) return;
    const sessions = [...this.sessions.values()];
    if (sessions.some((session) => this.queue.pendingFor(session.sessionId) > 0)) return;
    const parked = { ...this.saved.parked };
    for (const session of sessions) {
      if (!canForget(session)) continue;
      parked[session.sessionId] = session.bookmarks;
      this.sessions.delete(session.sessionId);
    }
    for (const [sessionId, bookmarks] of Object.entries(parked))
      if (Object.values(bookmarks).every((bookmark) => !existsSync(bookmark.path)))
        delete parked[sessionId];
    this.saved = {
      version: SNAPSHOT_VERSION,
      sessions: Object.fromEntries(
        [...this.sessions.values()].map((s) => [s.sessionId, snapshotOf(s)]),
      ),
      notes: this.notes.bookmark(),
      parked,
    };
    this.unsaved = false;
    this.attempt("could not save the snapshot", () => {
      this.options.snapshots.save(this.saved);
      this.notes.removeSettled();
    });
  }

  private shouldExit(): boolean {
    const busy =
      this.scheduled.size > 0 ||
      this.waitingForUploads.size > 0 ||
      this.notes.rotating() ||
      !this.queue.idle();
    if (busy) return false;
    const quiet = Date.now() - this.lastActivity;
    return (
      this.stopRequested ||
      quiet >= ABANDONED_EXIT_MS ||
      (quiet >= IDLE_EXIT_MS && !this.notes.unread() && [...this.sessions.values()].every(isIdle))
    );
  }

  private resumeReadsAfterUploads(): void {
    if (this.queue.full()) return;
    for (const sessionId of this.waitingForUploads) this.scheduleRead(sessionId);
    this.waitingForUploads.clear();
  }

  private tick(): void {
    this.attempt("could not refresh the lock", () => refreshLock(this.options.paths.lock));
    this.takeNotes();
    this.queue.flush();
    this.resumeReadsAfterUploads();
    this.saveSnapshot();
    if (this.shouldExit()) this.exit();
    else for (const sessionId of this.sessions.keys()) this.scheduleRead(sessionId);
  }

  private exit(): void {
    const { lock } = this.options.paths;
    this.unsaved = true;
    this.saveSnapshot();
    releaseLock(lock);
    if (!this.stopRequested && this.notes.unread() && takeLock(lock, this.options.version)) {
      this.log(`${WORKER_RESUMED_LOG} ${process.pid}`);
      return;
    }
    clearInterval(this.ticker);
    this.watcher?.close();
    this.log(`${WORKER_STOPPED_LOG} ${process.pid}`);
    this.stop();
  }
}

export async function runWorker(options: WorkerOptions): Promise<void> {
  mkdirSync(options.paths.folder, { recursive: true, mode: TRACER_FOLDER_MODE });
  if (!(await takeLockFromOlder(options.paths.lock, options.version))) return;
  const worker = new TracerWorker(options);
  const stopped = worker.stopped;
  try {
    worker.start();
  } catch (error) {
    worker.log(`worker failed to start: ${describe(error)}`);
    releaseLock(options.paths.lock);
    return;
  }
  await stopped;
}
