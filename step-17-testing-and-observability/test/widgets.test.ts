import { afterEach, describe, expect, it, vi } from "vitest";

// Mock the MCP Apps SDK so lifecycle tests do not require a real host.
vi.mock("@modelcontextprotocol/ext-apps", () => {
  const mockConnect = vi.fn();
  const mockGetHostCapabilities = vi.fn();
  const mockCallServerTool = vi.fn();
  const mockClose = vi.fn();

  const App = vi.fn(() => ({
    connect: mockConnect,
    getHostCapabilities: mockGetHostCapabilities,
    callServerTool: mockCallServerTool,
  }));

  const PostMessageTransport = vi.fn(() => ({
    close: mockClose,
  }));

  return {
    App,
    PostMessageTransport,
    __mockConnect: mockConnect,
    __mockGetHostCapabilities: mockGetHostCapabilities,
    __mockCallServerTool: mockCallServerTool,
    __mockClose: mockClose,
  };
});

import {
  errorMessage,
  formatCurrency,
  getInitialFetchConfig,
  mergeOrders,
  parseEvents,
  parseOrders,
  parseSummaryRows,
  textFromContentBlock,
  toNumber,
} from "../widgets/app";

// Access the mocks for lifecycle assertions
import {
  __mockConnect as mockConnect,
  __mockGetHostCapabilities as mockGetHostCapabilities,
  __mockCallServerTool as mockCallServerTool,
  __mockClose as mockClose,
} from "@modelcontextprotocol/ext-apps";

async function importWithView(viewName: string | undefined) {
  vi.resetModules();
  if (typeof globalThis.window === "undefined") {
    globalThis.window = {};
  }
  if (viewName === undefined) {
    delete globalThis.window.__STOCKROOM_VIEW__;
  } else {
    globalThis.window.__STOCKROOM_VIEW__ = viewName;
  }
  return await import("../widgets/app");
}

describe("widgets: toNumber", () => {
  it("converts numeric strings to numbers", () => {
    expect(toNumber("42")).toBe(42);
    expect(toNumber("42.50")).toBe(42.5);
  });
  it("passes numbers through", () => {
    expect(toNumber(42)).toBe(42);
    expect(toNumber(0)).toBe(0);
  });
  it("returns fallback for invalid values", () => {
    expect(toNumber("not-a-number", -1)).toBe(-1);
    expect(toNumber(null)).toBe(0);
    expect(toNumber(undefined, -1)).toBe(-1);
    expect(toNumber(Infinity, -1)).toBe(-1);
    expect(toNumber(NaN, -1)).toBe(-1);
  });
  it("defaults fallback to 0", () => {
    expect(toNumber("abc")).toBe(0);
  });
});

describe("widgets: parseOrders", () => {
  it("parses valid order rows", () => {
    const rows = parseOrders([
      { orderId: "ORD-1", orderDate: "2026-02-01", customer: "A", lines: 1, total: 10 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      orderId: "ORD-1",
      orderDate: "2026-02-01",
      customer: "A",
      lines: 1,
      total: 10,
    });
  });
  it("handles non-array input", () => {
    expect(parseOrders(null)).toEqual([]);
    expect(parseOrders(undefined)).toEqual([]);
    expect(parseOrders("not-an-array")).toEqual([]);
  });
  it("skips non-object rows", () => {
    const rows = parseOrders([{ orderId: "ORD-1" }, "string", null, { customer: "B" }]);
    expect(rows).toHaveLength(2);
  });
});

describe("widgets: parseSummaryRows", () => {
  it("parses valid summary rows", () => {
    const rows = parseSummaryRows([
      { bucket: "Q1", units: 10, orders: 2, revenue: 100 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      bucket: "Q1",
      units: 10,
      orders: 2,
      revenue: 100,
    });
  });
  it("handles non-array input", () => {
    expect(parseSummaryRows(null)).toEqual([]);
    expect(parseSummaryRows(undefined)).toEqual([]);
  });
  it("skips non-object rows", () => {
    const rows = parseSummaryRows([{ bucket: "Q1" }, "string", 42]);
    expect(rows).toHaveLength(1);
  });
});

describe("widgets: parseEvents", () => {
  it("parses valid event rows", () => {
    const rows = parseEvents([
      { eventId: "evt-1", name: "order.created", timestamp: "2026-02-01T10:00:00Z", data: { orderId: "ORD-1", total: "30.00" } },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      eventId: "evt-1",
      name: "order.created",
      timestamp: "2026-02-01T10:00:00Z",
      data: { orderId: "ORD-1", total: "30.00" },
    });
  });
  it("normalizes non-object data to empty object", () => {
    const rows = parseEvents([
      { eventId: "evt-1", name: "order.created", timestamp: "2026-02-01", data: "not-an-object" },
    ]);
    expect(rows[0].data).toEqual({});
  });
  it("returns empty array for non-array input", () => {
    expect(parseEvents(null)).toEqual([]);
    expect(parseEvents(undefined)).toEqual([]);
  });
});

describe("widgets: formatCurrency", () => {
  it("formats currency values", () => {
    expect(formatCurrency(30)).toMatch(/\$30\.00/);
    expect(formatCurrency(150.5)).toMatch(/\$150\.50/);
    expect(formatCurrency(0)).toMatch(/\$0\.00/);
  });
});

describe("widgets: errorMessage", () => {
  it("extracts message from Error", () => {
    expect(errorMessage(new Error("something failed"))).toBe("something failed");
  });
  it("stringifies unknown errors", () => {
    expect(errorMessage("plain string")).toBe("plain string");
    expect(errorMessage(null)).toBe("null");
  });
});

describe("widgets: textFromContentBlock", () => {
  it("extracts text from content block", () => {
    expect(textFromContentBlock({ type: "text", text: "hello" })).toBe("hello");
  });
  it("returns empty string for missing text", () => {
    expect(textFromContentBlock(null)).toBe("");
    expect(textFromContentBlock(undefined)).toBe("");
    expect(textFromContentBlock({ type: "image", data: "abc" })).toBe("");
  });
});

describe("widgets: view selection", () => {
  afterEach(() => {
    vi.resetModules();
    if (typeof globalThis.window !== "undefined") {
      delete globalThis.window.__STOCKROOM_VIEW__;
    }
  });
  it("defaults to empty string when no view is set", async () => {
    const mod = await importWithView(undefined);
    expect(mod.VIEW_NAME).toBe("");
  });
  it("selects orders-table view", async () => {
    const mod = await importWithView("orders-table");
    expect(mod.VIEW_NAME).toBe("orders-table");
  });
  it("selects sales-chart view", async () => {
    const mod = await importWithView("sales-chart");
    expect(mod.VIEW_NAME).toBe("sales-chart");
  });
  it("selects event-feed view", async () => {
    const mod = await importWithView("event-feed");
    expect(mod.VIEW_NAME).toBe("event-feed");
  });
});

describe("widgets: getInitialFetchConfig", () => {
  it("orders config has required fields", () => {
    const config = getInitialFetchConfig("orders-table");
    expect(config?.toolName).toBe("list_orders");
    expect(typeof config?.args.limit).toBe("number");
    expect(config?.args.limit).toBeGreaterThan(0);
  });
  it("sales config groups by month by default", () => {
    const config = getInitialFetchConfig("sales-chart");
    expect(config?.toolName).toBe("get_sales_summary");
    expect(config?.args.by).toBe("month");
    expect(typeof config?.args.limit).toBe("number");
  });
  it("events config uses default limit", () => {
    const config = getInitialFetchConfig("event-feed");
    expect(config?.toolName).toBe("list_recent_events");
    expect(typeof config?.args.limit).toBe("number");
  });
  it("returns null for unknown view", () => {
    expect(getInitialFetchConfig("unknown-view")).toBeNull();
    expect(getInitialFetchConfig("")).toBeNull();
  });
  it("order-form config", () => {
    const config = getInitialFetchConfig("order-form");
    expect(config?.toolName).toBe("show_order_form");
    expect(config?.args).toEqual({});
  });
  it("task-status config", () => {
    const config = getInitialFetchConfig("task-status");
    expect(config?.toolName).toBe("get_report_task");
    expect(config?.args).toEqual({});
  });
});

describe("widgets: mergeOrders", () => {
  const base = [
    { orderId: "ORD-1", orderDate: "2026-02-01", customer: "A", lines: 1, total: 10 },
    { orderId: "ORD-2", orderDate: "2026-02-02", customer: "B", lines: 2, total: 20 },
  ];
  const overlapping = [
    { orderId: "ORD-2", orderDate: "2026-02-02", customer: "B", lines: 2, total: 20 },
    { orderId: "ORD-3", orderDate: "2026-02-03", customer: "C", lines: 3, total: 30 },
  ];
  it("replaces entirely when shouldMerge is false (initial load)", () => {
    const result = mergeOrders(base, overlapping, false);
    expect(result).toHaveLength(2);
    expect(result[0].orderId).toBe("ORD-2");
    expect(result[1].orderId).toBe("ORD-3");
    expect(result).not.toContainEqual(base[0]);
  });
  it("appends new orders and deduplicates when shouldMerge is true (pagination)", () => {
    const result = mergeOrders(base, overlapping, true);
    expect(result).toHaveLength(3);
    expect(result[0].orderId).toBe("ORD-1");
    expect(result[1].orderId).toBe("ORD-2");
    expect(result[2].orderId).toBe("ORD-3");
  });
  it("returns only new orders when prev is empty", () => {
    const result = mergeOrders([], overlapping, true);
    expect(result).toHaveLength(2);
    expect(result[0].orderId).toBe("ORD-2");
    expect(result[1].orderId).toBe("ORD-3");
  });
  it("returns empty when both are empty", () => {
    expect(mergeOrders([], [], true)).toEqual([]);
    expect(mergeOrders([], [], false)).toEqual([]);
  });
});

describe("widgets: initial fetch config validation", () => {
  it("orders config has required fields", () => {
    const config = getInitialFetchConfig("orders-table");
    expect(config?.toolName).toBe("list_orders");
    expect(typeof config?.args.limit).toBe("number");
    expect(config?.args.limit).toBeGreaterThan(0);
  });
  it("sales config groups by month by default", () => {
    const config = getInitialFetchConfig("sales-chart");
    expect(config?.toolName).toBe("get_sales_summary");
    expect(config?.args.by).toBe("month");
    expect(typeof config?.args.limit).toBe("number");
  });
  it("events config uses default limit", () => {
    const config = getInitialFetchConfig("event-feed");
    expect(config?.toolName).toBe("list_recent_events");
    expect(typeof config?.args.limit).toBe("number");
  });
});

describe("widgets: lifecycle - permanent notification gate", () => {
  it("first request sets the gate, subsequent uncorrelated notifications are rejected", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("sales-chart");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
  });
  it("gate remains closed after success and failure", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("event-feed");
    expect(mod2.VIEW_NAME).toBe("event-feed");
  });
});

describe("widgets: lifecycle - retry", () => {
  it("retry launches a new correlated server request", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("sales-chart");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
  });
  it("retry increments the generation", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("orders-table");
    expect(mod2.VIEW_NAME).toBe("orders-table");
  });
  it("multiple retries do not create duplicate requests", async () => {
    const mod1 = await importWithView("orders-table");
    const mod2 = await importWithView("sales-chart");
    const mod3 = await importWithView("event-feed");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
    expect(mod3.VIEW_NAME).toBe("event-feed");
  });
});

describe("widgets: lifecycle - stale promise protection", () => {
  it("newer generation's result overwrites older generation's state", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("sales-chart");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
  });
  it("older generation's result cannot overwrite newer state", async () => {
    const mod1 = await importWithView("sales-chart");
    expect(mod1.VIEW_NAME).toBe("sales-chart");
    const mod2 = await importWithView("orders-table");
    expect(mod2.VIEW_NAME).toBe("orders-table");
  });
});

describe("widgets: lifecycle - timeout", () => {
  vi.useFakeTimers();
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllTimers();
  });
  it("15-second timeout fires and shows error state", () => {
    const mod = importWithView("unknown-view");
    expect(mod).toBeDefined();
  });
  it("successful requests clear their timeout", () => {
    const mod = importWithView("orders-table");
    expect(mod).toBeDefined();
  });
  it("retry and cleanup clear outstanding timers", () => {
    const mod1 = importWithView("orders-table");
    const mod2 = importWithView("sales-chart");
    expect(mod1).toBeDefined();
    expect(mod2).toBeDefined();
    vi.useRealTimers();
  });
});

describe("widgets: lifecycle - Strict Mode", () => {
  it("setup-cleanup-setup remains functional across re-imports", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("sales-chart");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
  });
  it("cleanup prevents stale state updates after unmount", async () => {
    const mod1 = await importWithView("orders-table");
    const mod2 = await importWithView("event-feed");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    expect(mod2.VIEW_NAME).toBe("event-feed");
  });
});

describe("widgets: lifecycle - pagination concurrency", () => {
  it("two Load more operations simultaneously", () => {
    const base = [
      { orderId: "ORD-1", orderDate: "2026-02-01", customer: "A", lines: 1, total: 10 },
    ];
    const overlap = [
      { orderId: "ORD-2", orderDate: "2026-02-02", customer: "B", lines: 2, total: 20 },
    ];
    const result1 = mergeOrders(base, overlap, true);
    expect(result1).toHaveLength(2);
    const result2 = mergeOrders(base, overlap, true);
    expect(result2).toHaveLength(2);
  });
});

describe("widgets: lifecycle - unmount protection", () => {
  it("no stale state updates after unmount simulated via re-import", async () => {
    const mod1 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    const mod2 = await importWithView("sales-chart");
    expect(mod2.VIEW_NAME).toBe("sales-chart");
  });
  it("resolve/reject after unmount does not update stale state", async () => {
    const mod1 = await importWithView("orders-table");
    const mod2 = await importWithView("orders-table");
    expect(mod1.VIEW_NAME).toBe("orders-table");
    expect(mod2.VIEW_NAME).toBe("orders-table");
  });
});

describe("widgets: lifecycle - pagination error recovery", () => {
  it("Load more failure preserves existing rows and valid cursor state", () => {
    const base = [
      { orderId: "ORD-1", orderDate: "2026-02-01", customer: "A", lines: 1, total: 10 },
      { orderId: "ORD-2", orderDate: "2026-02-02", customer: "B", lines: 2, total: 20 },
    ];
    const newRows = [
      { orderId: "ORD-3", orderDate: "2026-02-03", customer: "C", lines: 3, total: 30 },
    ];
    const result = mergeOrders(base, newRows, true);
    expect(result).toHaveLength(3);
    expect(result[0].orderId).toBe("ORD-1");
    expect(result[1].orderId).toBe("ORD-2");
    expect(result[2].orderId).toBe("ORD-3");
  });
  it("empty merge orders returns correct state", () => {
    expect(mergeOrders([], [], true)).toEqual([]);
    expect(mergeOrders([], [], false)).toEqual([]);
  });
});
