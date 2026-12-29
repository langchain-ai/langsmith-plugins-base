import { COUNT_LIMIT, METRIC_TAGS } from "./constants.js";
import type { PluginMetricEvent } from "./models.js";

export function normalizeEvent(
  name: unknown,
  tags: unknown,
  count: unknown,
): PluginMetricEvent | undefined {
  if (typeof name !== "string" || !Object.hasOwn(METRIC_TAGS, name)) return undefined;
  if (
    !tags ||
    typeof tags !== "object" ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1
  )
    return undefined;
  const metric = name as PluginMetricEvent["name"];
  const values = tags as Record<string, unknown>;
  const safe: Record<string, string> = {};
  for (const [key, allowed] of Object.entries(METRIC_TAGS[metric])) {
    const value = values[key];
    if (key === "reason" && values.result !== "dropped") continue;
    if (key === "run_type" && value === undefined) continue;
    if (typeof value !== "string") return undefined;
    if (allowed.includes(value)) safe[key] = value;
    else if (key === "command" || key === "run_type") safe[key] = "other";
    else return undefined;
  }
  return { name: metric, tags: safe, count: Math.min(COUNT_LIMIT, count) };
}

export function addEvent(counters: Map<string, PluginMetricEvent>, event: PluginMetricEvent): void {
  const key = `${event.name}:${Object.values(event.tags).join(":")}`;
  const count = Math.min(COUNT_LIMIT, (counters.get(key)?.count ?? 0) + event.count);
  counters.set(key, { ...event, count });
}
