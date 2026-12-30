import type { METRIC_TAGS, PLUGIN_VERSIONS } from "./constants.js";

export type PluginMetricName = keyof typeof METRIC_TAGS;
export type MetricsPlugin = keyof typeof PLUGIN_VERSIONS;

export interface PluginMetricsOptions {
  storageRoot: string;
  plugin: MetricsPlugin;
  version: string;
  endpoint: string;
  enabled?: boolean | undefined;
  flushIntervalMinutes?: number | undefined;
}

export interface PluginMetricEvent {
  name: PluginMetricName;
  tags: Record<string, string>;
  count: number;
}

export interface PluginMetrics {
  readonly enabled: boolean;
  record(name: PluginMetricName, tags: Record<string, string>, count?: number): void;
  takeEvents(): PluginMetricEvent[];
  flushIfDue(options?: MetricsFlushOptions): Promise<void>;
}

export interface MetricsFlushOptions {
  force?: boolean;
  persistOnly?: boolean;
}

export interface StoredMetrics {
  version?: string;
  lastFlush: number;
  counters: Map<string, PluginMetricEvent>;
}
