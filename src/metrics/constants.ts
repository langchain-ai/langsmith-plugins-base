const FAILURE_REASONS = ["auth", "rate_limit", "network", "server", "rejected", "other"];
export const PLUGIN_VERSIONS = { claude: "0.7.1", codex: "0.5.2", cursor: "0.8.2" } as const;
export const METRIC_TAGS = {
  turns: { result: ["ready", "missing_auth", "config_error"] },
  upload_attempts: { kind: ["initial", "retry"], result: ["accepted", ...FAILURE_REASONS] },
  upload_outcomes: {
    result: ["accepted", "dropped"],
    reason: FAILURE_REASONS,
    run_type: ["turn", "llm", "tool", "other"],
  },
  upload_latency: { result: ["accepted", "failed"], bucket: ["lt_1s", "1s_to_5s", "gt_5s"] },
  local_errors: { result: ["hook", "transcript", "queue_full"] },
  updates: { result: ["updated"] },
  commands: { result: ["ok", "error"], command: ["setup", "trace", "mute", "unmute", "other"] },
} satisfies Record<string, Record<string, readonly string[]>>;

export const METRICS_OFF = /^(1|true|yes|on)$/i;
export const PLUGIN_VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
export const DEFAULT_FLUSH_MINUTES = 5;
export const MAX_FLUSH_MINUTES = 1440;
export const MINUTE_MS = 60_000;
export const METRICS_TIMEOUT_MS = 2_000;
export const POINT_LIMIT = 100;
export const COUNT_LIMIT = 10 * POINT_LIMIT;
export const BODY_LIMIT = 8192;
export const METRICS_DIRECTORY = "plugin-metrics";
export const METRICS_WARNING = "Could not report plugin metrics";
