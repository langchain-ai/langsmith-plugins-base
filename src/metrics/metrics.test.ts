import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPluginMetrics, parsePluginMetricsConfig } from "./index.js";
import type { PluginMetricsOptions } from "./models.js";

let root: string;
const now = new Date("2026-12-01T00:00:00Z").valueOf();
const options = (overrides: Partial<PluginMetricsOptions> = {}): PluginMetricsOptions => ({
  storageRoot: root,
  endpoint: "http://127.0.0.1:1/metrics",
  plugin: "claude",
  version: "0.7.1",
  ...overrides,
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-metrics-"));
  vi.stubEnv("LANGSMITH_DISABLE_METRICS", "");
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
  const fetcher = vi.fn(async () => new Response());
  vi.stubGlobal("fetch", fetcher);
  const config = parsePluginMetricsConfig({ flush_interval_minutes: 2 });
  const first = createPluginMetrics(options(config));
  first.record("turns", { result: "ready" });
  await first.flushIfDue();
  const second = createPluginMetrics(options(config));
  second.record("turns", { result: "ready" });
  vi.setSystemTime(now + 119_999);
  await second.flushIfDue();
  expect(fetcher).not.toHaveBeenCalled();
  vi.setSystemTime(now + 120_000);
  await createPluginMetrics(options(config)).flushIfDue();
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    options().endpoint,
    expect.objectContaining({ method: "POST", body: expect.stringContaining('"asInt":"2"') }),
  );
});

it("does not post with either opt-out and rejects invalid intervals", async () => {
  const fetcher = vi.fn(async () => new Response());
  vi.stubGlobal("fetch", fetcher);
  const disabled = createPluginMetrics(options(parsePluginMetricsConfig({ enabled: false })));
  vi.stubEnv("LANGSMITH_DISABLE_METRICS", "true");
  for (const recorder of [disabled, createPluginMetrics(options())]) {
    recorder.record("turns", { result: "ready" });
    expect(recorder.takeEvents()).toEqual([]);
    await recorder.flushIfDue({ force: true });
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(parsePluginMetricsConfig({ flush_interval_minutes: 0 })).toEqual({});
  expect(parsePluginMetricsConfig({ flush_interval_minutes: "1" })).toEqual({});
});

it("only sends allowlisted tags and integer deltas without credentials", async () => {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response());
  vi.stubGlobal("fetch", fetcher);
  const recorder = createPluginMetrics(options({ version: "9.123.4" }));
  recorder.record("commands", { command: "private-text", result: "ok", user: "private-id" }, 101);
  await recorder.flushIfDue();
  const [url, { body, headers }] = fetcher.mock.calls[0]!;
  expect(url).toBe(options().endpoint);
  expect(headers).toEqual({ "Content-Type": "application/json" });
  const metrics = JSON.parse(String(body)).resourceMetrics[0].scopeMetrics[0].metrics;
  const attributes = [
    ["plugin", "claude"],
    ["version", "other"],
    ["result", "ok"],
    ["command", "other"],
  ].map(([key, value]) => ({ key, value: { stringValue: value } }));
  expect(metrics).toEqual([
    {
      name: "langsmith.plugin.commands",
      sum: {
        aggregationTemporality: 1,
        isMonotonic: true,
        dataPoints: [
          { asInt: "100", attributes },
          { asInt: "1", attributes },
        ],
      },
    },
  ]);
});

it("keeps batches below the collector limit and does not retry a failed send", async () => {
  const fetcher = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(null, { status: 503 }),
  );
  vi.stubGlobal("fetch", fetcher);
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  const recorder = createPluginMetrics(options());
  for (const command of ["setup", "trace", "mute", "unmute", "other"])
    recorder.record("commands", { command, result: "ok" }, 1000);
  await recorder.flushIfDue({ force: true });
  await recorder.flushIfDue({ force: true });
  await recorder.flushIfDue({ force: true });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(warning).toHaveBeenCalledTimes(2);
  const bodies = fetcher.mock.calls.map(([, init]) => String(init.body));
  expect(bodies.every((body) => Buffer.byteLength(body) <= 8192)).toBe(true);
  const points = bodies.flatMap(
    (body) =>
      JSON.parse(body).resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints as {
        asInt: string;
      }[],
  );
  expect(points.map(({ asInt }) => asInt)).toEqual(Array.from({ length: 50 }, () => "100"));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

it("releases the local metrics lock before sending and records the next version once", async () => {
  const started = deferred<void>();
  const response = deferred<Response>();
  const requests: string[] = [];
  const fetcher = vi.fn((_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    started.resolve();
    return response.promise;
  });
  vi.stubGlobal("fetch", fetcher);
  const first = createPluginMetrics(options());
  first.record("turns", { result: "ready" });
  const pending = first.flushIfDue({ force: true });
  await started.promise;
  try {
    const next = createPluginMetrics(options({ version: "0.7.2" }));
    next.record("turns", { result: "missing_auth" });
    await next.flushIfDue({ persistOnly: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const nextProcess = createPluginMetrics(options({ version: "0.7.2" }));
    response.resolve(new Response());
    await pending;
    await nextProcess.flushIfDue({ force: true });
    await nextProcess.flushIfDue({ force: true });
    expect(requests).toHaveLength(2);
    const metrics = JSON.parse(requests[1]!).resourceMetrics[0].scopeMetrics[0].metrics;
    expect(
      metrics.map(({ name, sum }: { name: string; sum: { dataPoints: { asInt: string }[] } }) => [
        name,
        sum.dataPoints.map(({ asInt }) => asInt),
      ]),
    ).toEqual([
      ["langsmith.plugin.updates", ["1"]],
      ["langsmith.plugin.turns", ["1"]],
    ]);
  } finally {
    response.resolve(new Response());
    await pending;
  }
});
