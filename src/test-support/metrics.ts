import { createPluginMetrics, type PluginMetricsOptions } from "../metrics/index.js";

export const TEST_METRICS_ENDPOINT = "http://127.0.0.1:1/metrics";

export function testMetrics(storageRoot = ".", options?: Partial<PluginMetricsOptions>) {
  return createPluginMetrics({
    storageRoot,
    plugin: "claude",
    version: "0.7.1",
    endpoint: TEST_METRICS_ENDPOINT,
    ...options,
  });
}
