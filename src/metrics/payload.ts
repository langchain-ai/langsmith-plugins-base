import { BODY_LIMIT, POINT_LIMIT } from "./constants.js";
import type { MetricsPlugin, PluginMetricEvent } from "./models.js";

function point(plugin: MetricsPlugin, tags: PluginMetricEvent["tags"], count: number, now: number) {
  return {
    timeUnixNano: `${now}000000`,
    asInt: String(count),
    attributes: Object.entries({ plugin, ...tags }).map(([key, stringValue]) => ({
      key,
      value: { stringValue },
    })),
  };
}

function metric(name: string) {
  return {
    name: `langsmith.plugin.${name}`,
    sum: {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: [] as ReturnType<typeof point>[],
    },
  };
}

export function makeBatch(
  counters: Map<string, PluginMetricEvent>,
  plugin: MetricsPlugin,
  now: number,
) {
  const metrics: ReturnType<typeof metric>[] = [];
  const payload = { resourceMetrics: [{ scopeMetrics: [{ metrics }] }] };
  let bytes = Buffer.byteLength(JSON.stringify(payload));
  const groups = new Map<string, ReturnType<typeof metric>>();
  const remainder = new Map<string, PluginMetricEvent>();
  for (const [key, { name, tags, count }] of counters) {
    const existing = groups.get(name);
    const group = existing ?? metric(name);
    let overhead = existing
      ? 1
      : Buffer.byteLength(JSON.stringify(group)) + Number(metrics.length > 0);
    let left = count;
    while (left > 0) {
      const take = Math.min(POINT_LIMIT, left);
      const next = point(plugin, tags, take, now);
      const size = Buffer.byteLength(JSON.stringify(next)) + overhead;
      if (bytes + size > BODY_LIMIT) break;
      group.sum.dataPoints.push(next);
      bytes += size;
      left -= take;
      overhead = 1;
    }
    if (!existing && left < count) {
      groups.set(name, group);
      metrics.push(group);
    }
    if (left > 0) remainder.set(key, { name, tags, count: left });
  }
  return { body: metrics.length ? JSON.stringify(payload) : undefined, remainder };
}
