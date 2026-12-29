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

function readState(raw: string | undefined, now: number): StoredMetrics {
  const counters = new Map<string, PluginMetricEvent>();
  let stored: Record<string, unknown>;
  try {
    stored = raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>);
  } catch {
    return { counters, lastFlush: now };
  }
  if (!stored || typeof stored !== "object") return { counters, lastFlush: now };
  const { version, lastFlush, events } = stored;
  if (Array.isArray(events)) {
    for (const entry of events) {
      const event = normalizeEvent(entry?.name, entry?.tags, entry?.count);
      if (event) addEvent(counters, event);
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
  return withFileLock(
    path,
    async () => {
      const now = Date.now();
      const raw = await readPrivateFile(root, path);
      const previous = readState(raw, now);
      const counters =
        previous.version === version ? previous.counters : new Map<string, PluginMetricEvent>();
      if (version && previous.version && newerVersion(version, previous.version))
        addEvent(counters, { name: "updates", tags: { result: "updated" }, count: 1 });
      for (const event of events) addEvent(counters, event);
      const interval = validInterval(options.flushIntervalMinutes)
        ? options.flushIntervalMinutes
        : DEFAULT_FLUSH_MINUTES;
      const due =
        force ||
        now - previous.lastFlush >= interval * MINUTE_MS ||
        [...counters.values()].some(({ count }) => count >= POINT_LIMIT);
      const batch = due && !persistOnly ? makeBatch(counters, options.plugin, version) : undefined;
      const data = JSON.stringify({
        version,
        lastFlush: batch?.body === undefined ? previous.lastFlush : now,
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
      try {
        const body = await prepareBatch(options, takeEvents(), flushOptions);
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
