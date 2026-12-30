import { join, resolve } from "node:path";
import { withFileLock } from "../storage/index.js";
import {
  ensurePrivateDirectory,
  publishExclusive,
  readPrivateFile,
  replacePrivateFile,
} from "../storage/capture/utils/atomic-file.js";
import {
  DEFAULT_FLUSH_MINUTES,
  MAX_FLUSH_MINUTES,
  METRICS_DIRECTORY,
  METRICS_OFF,
  METRICS_TIMEOUT_MS,
  METRICS_WARNING,
  MINUTE_MS,
  PLUGIN_VERSION,
  PLUGIN_VERSIONS,
  POINT_LIMIT,
} from "./constants.js";
import { addEvent, normalizeEvent } from "./events.js";
import type {
  MetricsFlushOptions,
  PluginMetricEvent,
  PluginMetrics,
  PluginMetricsOptions,
  StoredMetrics,
} from "./models.js";
import { makeBatch } from "./payload.js";

export type {
  PluginMetricEvent,
  PluginMetricName,
  PluginMetrics,
  PluginMetricsOptions,
} from "./models.js";

export function parsePluginMetricsConfig(
  value: unknown,
): Pick<PluginMetricsOptions, "enabled" | "flushIntervalMinutes"> {
  if (!value || typeof value !== "object") return {};
  const { enabled, flush_interval_minutes: interval } = value as Record<string, unknown>;
  return {
    ...(typeof enabled === "boolean" ? { enabled } : {}),
    ...(validInterval(interval) ? { flushIntervalMinutes: interval } : {}),
  };
}

function validInterval(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_FLUSH_MINUTES
  );
}

function newerVersion(current: string, previous: string): boolean {
  const after = current.split(".").map(Number);
  const before = previous.split(".").map(Number);
  const part = after.findIndex((value, index) => value !== before[index]);
  return part !== -1 && after[part]! > before[part]!;
}

function readState(raw: string | undefined, now: number, allowedVersion: string): StoredMetrics {
  const counters = new Map<string, PluginMetricEvent>();
  let stored: Record<string, unknown> | undefined;
  try {
    if (raw !== undefined) stored = JSON.parse(raw);
  } catch {}
  const { version, lastFlush, events } = stored ?? {};
  if (Array.isArray(events)) {
    for (const entry of events) {
      const event = normalizeEvent(entry?.name, entry?.tags, entry?.count);
      if (!event) continue;
      event.tags.version =
        (entry.tags.version ?? version) === allowedVersion ? allowedVersion : "other";
      addEvent(counters, event);
    }
  }
  return {
    ...(typeof version === "string" && PLUGIN_VERSION.test(version) ? { version } : {}),
    lastFlush: typeof lastFlush === "number" && lastFlush > 0 && lastFlush <= now ? lastFlush : now,
    counters,
  };
}

async function prepareBatch(
  options: PluginMetricsOptions,
  events: PluginMetricEvent[],
  { force, persistOnly }: MetricsFlushOptions,
): Promise<string | undefined> {
  const root = resolve(options.storageRoot);
  const directory = await ensurePrivateDirectory(root, [METRICS_DIRECTORY]);
  const path = join(directory, `${options.plugin}.json`);
  const version = PLUGIN_VERSION.test(options.version) ? options.version : undefined;
  const allowedVersion = PLUGIN_VERSIONS[options.plugin];
  const label = version === allowedVersion ? version : "other";
  const interval = validInterval(options.flushIntervalMinutes)
    ? options.flushIntervalMinutes
    : DEFAULT_FLUSH_MINUTES;
  return withFileLock(
    path,
    async () => {
      const now = Date.now();
      const raw = await readPrivateFile(root, path);
      const { version: previous, lastFlush, counters } = readState(raw, now, allowedVersion);
      const add = ({ tags, ...event }: PluginMetricEvent) =>
        addEvent(counters, { ...event, tags: { ...tags, version: label } });
      const updated = version && previous && newerVersion(version, previous);
      if (updated) add({ name: "updates", tags: { result: "updated" }, count: 1 });
      events.forEach(add);
      const due =
        !persistOnly &&
        (force ||
          now - lastFlush >= interval * MINUTE_MS ||
          [...counters.values()].some(({ count }) => count >= POINT_LIMIT));
      const batch = due ? makeBatch(counters, options.plugin, now) : undefined;
      const data = JSON.stringify({
        version: updated ? version : (previous ?? version),
        lastFlush: batch?.body === undefined ? lastFlush : now,
        events: [...(batch?.remainder ?? counters).values()],
      });
      if (data !== raw) {
        if (raw === undefined) await publishExclusive(path, data);
        else await replacePrivateFile(root, path, data);
      }
      return batch?.body;
    },
    { timeoutMs: METRICS_TIMEOUT_MS },
  );
}

export function createPluginMetrics(options: PluginMetricsOptions): PluginMetrics {
  const enabled =
    Object.hasOwn(PLUGIN_VERSIONS, options.plugin) &&
    options.enabled !== false &&
    !METRICS_OFF.test(process.env.LANGSMITH_DISABLE_METRICS?.trim() ?? "");
  const counters = new Map<string, PluginMetricEvent>();
  const takeEvents = (): PluginMetricEvent[] => {
    const events = [...counters.values()];
    counters.clear();
    return events;
  };
  return {
    enabled,
    record(name, tags, count = 1) {
      if (!enabled) return;
      const event = normalizeEvent(name, tags, count);
      if (event) addEvent(counters, event);
    },
    takeEvents,
    async flushIfDue(flushOptions = {}) {
      if (!enabled) return;
      const events = takeEvents();
      try {
        const body = await prepareBatch(options, events, flushOptions).catch((error: unknown) => {
          for (const event of events) addEvent(counters, event);
          throw error;
        });
        if (body === undefined) return;
        const response = await fetch(options.endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(METRICS_TIMEOUT_MS),
        });
        void response.body?.cancel().catch(() => {});
        if (!response.ok) console.warn(METRICS_WARNING);
      } catch {
        console.warn(METRICS_WARNING);
      }
    },
  };
}
