import { BODY_LIMIT, PLUGIN_VERSIONS, POINT_LIMIT } from "./constants.js";
import type { MetricsPlugin, PluginMetricEvent } from "./models.js";

function encode(events: PluginMetricEvent[], plugin: MetricsPlugin, version: string): string {
  const grouped = new Map<PluginMetricEvent["name"], PluginMetricEvent[]>();
  for (const point of events) {
    const group = grouped.get(point.name);
    if (group) group.push(point);
    else grouped.set(point.name, [point]);
  }
  const metrics = [...grouped].map(([name, points]) => ({
    name: `langsmith.plugin.${name}`,
    sum: {
      aggregationTemporality: 1,
      isMonotonic: true,
      dataPoints: points.map(({ tags, count }) => ({
        asInt: String(count),
        attributes: Object.entries({ plugin, version, ...tags }).map(([key, value]) => ({
          key,
          value: { stringValue: value },
        })),
      })),
    },
  }));
  return JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics }] }] });
}

export function makeBatch(
  counters: Map<string, PluginMetricEvent>,
  plugin: MetricsPlugin,
  version?: string,
) {
  const label = PLUGIN_VERSIONS[plugin] === version ? version : "other";
  const points: PluginMetricEvent[] = [];
  const remainder = new Map<string, PluginMetricEvent>();
  let body: string | undefined;
  for (const [key, event] of counters) {
    let left = event.count;
    while (left > 0) {
      const count = Math.min(POINT_LIMIT, left);
      points.push({ ...event, count });
      const candidate = encode(points, plugin, label);
      if (Buffer.byteLength(candidate) > BODY_LIMIT) {
        points.pop();
        break;
      }
      body = candidate;
      left -= count;
    }
    if (left > 0) remainder.set(key, { ...event, count: left });
  }
  return { body, remainder };
}
