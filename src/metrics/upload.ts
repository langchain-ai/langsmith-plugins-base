import type { JsonValue, StoredCapture } from "../storage/capture/models.js";
import { UploadDeadlineError } from "../tracing/upload/errors.js";
import { errorCode, failureStatus } from "../utils/errors.js";
import type { PluginMetricName, PluginMetrics } from "./models.js";

export type UploadFailure = "auth" | "rate_limit" | "network" | "server" | "rejected" | "other";

const NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function recordPluginMetric(
  metrics: PluginMetrics | undefined,
  name: PluginMetricName,
  tags: Record<string, string>,
  count?: number,
): void {
  try {
    if (metrics?.enabled) metrics.record(name, tags, count);
  } catch {}
}

export function uploadFailure(error: unknown): UploadFailure {
  for (let depth = 0; depth < 4 && error !== undefined; depth += 1) {
    const status = failureStatus(error);
    if (status === 401 || status === 403) return "auth";
    if (status === 429) return "rate_limit";
    if (status !== undefined && status >= 500) return "server";
    if (status !== undefined && status >= 400) return "rejected";
    if (NETWORK_CODES.has(errorCode(error) ?? "")) return "network";
    if (!(error instanceof Error)) break;
    if (
      error instanceof UploadDeadlineError ||
      error.name === "TimeoutError" ||
      error.name === "AbortError"
    )
      return "network";
    error = error.cause;
  }
  return "other";
}

export function uploadRunType(runType: unknown, metadataRunType: unknown): string | undefined {
  if (runType === "llm" || runType === "tool") return runType;
  if (runType === "turn" || (runType === "chain" && metadataRunType === "root")) return "turn";
  return typeof runType === "string" ? "other" : undefined;
}

function jsonField(value: JsonValue | undefined, name: string): JsonValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value[name]
    : undefined;
}

export function storedUploadRunType(record: StoredCapture): string | undefined {
  return uploadRunType(
    jsonField(jsonField(record.normalizedPayload, "run"), "run_type"),
    jsonField(record.metadataProvenance, "runType"),
  );
}

export function recordUploadAttempt(
  metrics: PluginMetrics,
  retry: boolean,
  elapsed: number,
  failure?: UploadFailure,
): void {
  const bucket = elapsed < 1_000 ? "lt_1s" : elapsed <= 5_000 ? "1s_to_5s" : "gt_5s";
  recordPluginMetric(metrics, "upload_attempts", {
    kind: retry ? "retry" : "initial",
    result: failure ?? "accepted",
  });
  recordPluginMetric(metrics, "upload_latency", {
    result: failure ? "failed" : "accepted",
    bucket,
  });
}

export function recordUploadOutcome(
  metrics: PluginMetrics | undefined,
  runType: string | undefined,
  failure?: UploadFailure,
): void {
  recordPluginMetric(metrics, "upload_outcomes", {
    result: failure === undefined ? "accepted" : "dropped",
    ...(failure === undefined ? {} : { reason: failure }),
    ...(runType === undefined ? {} : { run_type: runType }),
  });
}
