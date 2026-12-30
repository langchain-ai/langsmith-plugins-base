import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testMetrics, TEST_METRICS_ENDPOINT } from "../test-support/metrics.js";
import { parsePluginMetricsConfig } from "./index.js";
import type { PluginMetricsOptions } from "./models.js";

let root: string;
let status: number;
const respond = async (_url: string, _init: RequestInit) => new Response(null, { status });
const post = vi.fn(respond);
const now = Date.UTC(2026, 11, 1);
const recorder = (options?: Partial<PluginMetricsOptions>) => testMetrics(root, options);

function decode(body: unknown) {
  const metrics = JSON.parse(String(body)).resourceMetrics[0].scopeMetrics[0].metrics;
  const points: { name: string; asInt: string; version: string }[] = [];
  for (const { name, sum } of metrics) {
    for (const { asInt, attributes } of sum.dataPoints) {
      const version = attributes.find(({ key }: { key: string }) => key === "version");
      points.push({ name, asInt, version: version?.value.stringValue });
    }
  }
  return points;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-metrics-"));
  vi.stubEnv("LANGSMITH_DISABLE_METRICS", "");
  status = 200;
  vi.stubGlobal("fetch", post.mockReset().mockImplementation(respond));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

it("batches across processes until the configured interval elapses", async () => {
  const config = parsePluginMetricsConfig({ flush_interval_minutes: 2 });
  for (const elapsed of [0, 119_999]) {
    vi.setSystemTime(now + elapsed);
    const metrics = recorder(config);
    metrics.record("turns", { result: "ready" });
    await metrics.flushIfDue();
  }
  expect(post).not.toHaveBeenCalled();
  vi.setSystemTime(now + 120_000);
  await recorder(config).flushIfDue();
  expect(post).toHaveBeenCalledExactlyOnceWith(
    TEST_METRICS_ENDPOINT,
    expect.objectContaining({ method: "POST", body: expect.stringContaining('"asInt":"2"') }),
  );
});

it("does not post with either opt-out and rejects invalid intervals", async () => {
  const disabled = recorder({ enabled: false });
  vi.stubEnv("LANGSMITH_DISABLE_METRICS", "true");
  for (const metrics of [disabled, recorder()]) {
    metrics.record("turns", { result: "ready" });
    expect(metrics.takeEvents()).toEqual([]);
    await metrics.flushIfDue({ force: true });
  }
  expect(post).not.toHaveBeenCalled();
  expect(parsePluginMetricsConfig({ flush_interval_minutes: 0 })).toEqual({});
  expect(parsePluginMetricsConfig({ flush_interval_minutes: "1" })).toEqual({});
});

it("only sends allowlisted tags and integer deltas without credentials", async () => {
  const metrics = recorder({ version: "9.123.4" });
  metrics.record("commands", { command: "private-text", result: "ok", user: "private-id" }, 101);
  await metrics.flushIfDue();
  const [url, init] = post.mock.calls[0]!;
  expect(url).toBe(TEST_METRICS_ENDPOINT);
  expect(init?.headers).toEqual({ "Content-Type": "application/json" });
  const {
    metrics: [metric],
  } = JSON.parse(String(init?.body)).resourceMetrics[0].scopeMetrics[0];
  expect(metric.name).toBe("langsmith.plugin.commands");
  const { dataPoints, ...sum } = metric.sum;
  expect(sum).toEqual({ aggregationTemporality: 1, isMonotonic: true });
  const tags = { plugin: "claude", result: "ok", command: "other", version: "other" };
  expect(dataPoints).toEqual(
    ["100", "1"].map((asInt) => ({
      asInt,
      timeUnixNano: `${now}000000`,
      attributes: Object.entries(tags).map(([key, stringValue]) => ({
        key,
        value: { stringValue },
      })),
    })),
  );
});

it("keeps batches below the collector limit and does not retry a failed send", async () => {
  status = 503;
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const metrics = recorder();
  for (const command of ["setup", "trace", "mute", "unmute", "other"])
    metrics.record("commands", { command, result: "ok" }, 1000);
  for (let i = 0; i < 3; i++) await metrics.flushIfDue({ force: true });
  expect(post).toHaveBeenCalledTimes(2);
  expect(warning).toHaveBeenCalledTimes(2);
  const bodies = post.mock.calls.map(([, init]) => String(init?.body));
  expect(bodies.every((body) => Buffer.byteLength(body) <= 8192)).toBe(true);
  expect(bodies.flatMap(decode).map(({ asInt }) => asInt)).toEqual(Array(50).fill("100"));
});

it("keeps unsaved counts after a local write failure", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const storageRoot = join(root, "blocked");
  await writeFile(storageRoot, "not a directory");
  const metrics = recorder({ storageRoot });
  metrics.record("turns", { result: "ready" }, 3);
  await metrics.flushIfDue({ force: true });
  expect(warning).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  await rm(storageRoot);
  await metrics.flushIfDue({ force: true });
  expect(decode(post.mock.calls[0]?.[1]?.body).map(({ asInt }) => asInt)).toEqual(["3"]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

it("releases the local metrics lock before sending and records the next version once", async () => {
  const response = deferred<Response>();
  post.mockReturnValue(response.promise);
  const first = recorder();
  first.record("turns", { result: "ready" });
  const pending = first.flushIfDue({ force: true });
  try {
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    first.record("turns", { result: "ready" }, 12);
    await first.flushIfDue({ persistOnly: true });
    const next = recorder({ version: "0.7.2" });
    next.record("turns", { result: "missing_auth" });
    await next.flushIfDue({ persistOnly: true });
    expect(post).toHaveBeenCalledTimes(1);
    await first.flushIfDue({ persistOnly: true });
    response.resolve(new Response());
    for (let i = 0; i < 2; i++) await next.flushIfDue({ force: true });
    expect(post).toHaveBeenCalledTimes(2);
    expect(decode(post.mock.calls[1]?.[1].body)).toEqual([
      { name: "langsmith.plugin.turns", asInt: "12", version: "0.7.1" },
      { name: "langsmith.plugin.turns", asInt: "1", version: "other" },
      { name: "langsmith.plugin.updates", asInt: "1", version: "other" },
    ]);
  } finally {
    response.resolve(new Response());
    await pending;
  }
});
