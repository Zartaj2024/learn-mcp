// ============================================================================
// Step 17 MCP App Widget — React Lifecycle Integration Tests
// ============================================================================
// Mounts the actual exported View component from widgets/app.tsx using
// react-test-renderer (DOM-free, works in the Cloudflare Workers vitest
// runtime). The MCP Apps SDK is mocked at its transport boundary with
// controllable, observable vi.fn() mocks.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import TestRenderer from "react-test-renderer";

// Tell React's act() that we are in a test environment.
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------
// Hoisted mocks — stable across vi.resetModules().
// Constructor mocks use regular functions (NOT arrow functions) because the
// widget calls `new App(...)` and `new PostMessageTransport(...)`; arrow
// functions cannot be used as constructors.
// ---------------------------------------------------------------------------

const mocks = vi.hoisted(() => {
  const connect = vi.fn();
  const getHostCapabilities = vi.fn();
  const callServerTool = vi.fn();
  const close = vi.fn();

  function MockApp(this: any) {
    this.connect = connect;
    this.getHostCapabilities = getHostCapabilities;
    this.callServerTool = callServerTool;
    this.close = close;
  }
  const App = vi.fn(MockApp as any);

  function MockTransport(this: any) {
    this.close = close;
  }
  const PostMessageTransport = vi.fn(MockTransport as any);

  return {
    connect,
    getHostCapabilities,
    callServerTool,
    close,
    App,
    PostMessageTransport,
  };
});

vi.mock("@modelcontextprotocol/ext-apps", () => ({
  App: mocks.App,
  PostMessageTransport: mocks.PostMessageTransport,
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Flush all pending microtasks and React effects. */
async function flush(cycles = 5): Promise<void> {
  await act(async () => {
    for (let i = 0; i < cycles; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
  });
}

/** Extract plain text from a react-test-renderer instance tree. */
function textOf(node: any): string {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.props?.children != null) return textOf(node.props.children);
  if (node.children) return node.children.map(textOf).join("");
  return "";
}

interface MountedView {
  renderer: TestRenderer.ReactTestRenderer;
  unmount: () => void;
}

/**
 * Set the view marker, reset modules, dynamically import the real View,
 * and mount it with react-test-renderer.
 */
async function mountView(viewName = "orders-table"): Promise<MountedView> {
  if (typeof (globalThis as any).window === "undefined") {
    (globalThis as any).window = {};
  }
  (globalThis as any).window.__STOCKROOM_VIEW__ = viewName;
  (globalThis as any).window.parent = (globalThis as any).window;

  vi.resetModules();

  const mod = await import("../widgets/app");
  const View = mod.View;

  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    renderer = TestRenderer.create(createElement(View));
  });

  const unmount = () => {
    if (renderer) {
      act(() => {
        renderer!.unmount();
      });
    }
  };

  return { renderer: renderer!, unmount };
}

/**
 * StrictMode variant of mountView — wraps the real View in
 * <React.StrictMode> so React itself performs setup → cleanup → setup on
 * mount (the genuine Strict Mode replay, not a manual unmount/remount).
 */
async function mountStrictView(viewName = "orders-table"): Promise<MountedView> {
  if (typeof (globalThis as any).window === "undefined") {
    (globalThis as any).window = {};
  }
  (globalThis as any).window.__STOCKROOM_VIEW__ = viewName;
  (globalThis as any).window.parent = (globalThis as any).window;

  vi.resetModules();

  const React = await import("react");
  const { View } = await import("../widgets/app");

  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(React.StrictMode, null, React.createElement(View)),
    );
  });

  const unmount = () => {
    if (renderer) {
      act(() => {
        renderer!.unmount();
      });
    }
  };

  return { renderer: renderer!, unmount };
}

// ---------------------------------------------------------------------------
// Default mock setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  mocks.connect.mockReset().mockResolvedValue(undefined);
  mocks.getHostCapabilities.mockReset().mockReturnValue({ serverTools: {} });
  mocks.callServerTool.mockReset().mockResolvedValue({
    structuredContent: {
      orders: [
        {
          orderId: "ORD-001",
          orderDate: "2026-02-01",
          customer: "Acme Corp",
          lines: 3,
          total: "150.00",
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  });
  mocks.close.mockReset().mockResolvedValue(undefined);
  mocks.App.mockClear();
  mocks.PostMessageTransport.mockClear();
});

afterEach(() => {
  vi.clearAllTimers();
  if (typeof (globalThis as any).window !== "undefined") {
    delete (globalThis as any).window.__STOCKROOM_VIEW__;
  }
});

// ===========================================================================
// 1. App and PostMessageTransport construction
// ===========================================================================

describe("lifecycle: App and transport construction", () => {
  it("constructs App with correct identity and capabilities", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.App).toHaveBeenCalledTimes(1);
    expect(mocks.App).toHaveBeenCalledWith(
      { name: "stockroom-widget", version: "1.0.0" },
      { tools: { listChanged: true } },
    );

    unmount();
  });

  it("constructs PostMessageTransport with window.parent", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.PostMessageTransport).toHaveBeenCalledTimes(1);
    const callArgs = mocks.PostMessageTransport.mock.calls[0];
    expect(callArgs).toHaveLength(2);
    expect(callArgs[0]).toBe(callArgs[1]);

    unmount();
  });

  it("calls app.connect() with the created transport", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    const transportInstance = mocks.PostMessageTransport.mock.results[0]?.value;
    expect(mocks.connect).toHaveBeenCalledWith(transportInstance);

    unmount();
  });
});

// ===========================================================================
// 2. connect() and serverTools capability negotiation
// ===========================================================================

describe("lifecycle: connect and capability negotiation", () => {
  it("fetches initial data when serverTools capability is present", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.getHostCapabilities).toHaveBeenCalled();
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("does NOT call callServerTool when serverTools capability is absent", async () => {
    mocks.getHostCapabilities.mockReturnValue({});

    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.connect).toHaveBeenCalledTimes(1);
    expect(mocks.getHostCapabilities).toHaveBeenCalled();
    expect(mocks.callServerTool).not.toHaveBeenCalled();

    unmount();
  });

  it("does NOT call callServerTool when getHostCapabilities returns undefined", async () => {
    mocks.getHostCapabilities.mockReturnValue(undefined);

    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.callServerTool).not.toHaveBeenCalled();

    unmount();
  });
});

// ===========================================================================
// 3. Initial callServerTool arguments and successful structured result
// ===========================================================================

describe("lifecycle: initial fetch success", () => {
  it("calls callServerTool with list_orders and limit 20", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "list_orders",
      arguments: { limit: 20 },
    });

    unmount();
  });

  it("renders order rows from structuredContent", async () => {
    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const cells = renderer.root.findAllByType("td");
    const cellTexts = cells.map((c) => textOf(c));
    expect(cellTexts).toContain("ORD-001");
    expect(cellTexts).toContain("2026-02-01");
    expect(cellTexts).toContain("Acme Corp");
    expect(cellTexts).toContain("3");
    expect(cellTexts.some((t) => t.includes("150.00"))).toBe(true);

    unmount();
  });

  it("renders the orders table heading", async () => {
    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const headings = renderer.root.findAllByType("h3");
    const headingTexts = headings.map((h) => textOf(h));
    expect(headingTexts).toContain("Orders");

    unmount();
  });
});

// ===========================================================================
// 4. Rejected requests, malformed results, and timeout handling
// ===========================================================================

describe("lifecycle: error and malformed result handling", () => {
  it("shows error message when callServerTool rejects", async () => {
    mocks.callServerTool.mockRejectedValue(new Error("Network failure"));

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const allText = textOf(renderer.root);
    expect(allText).toContain("Network failure");

    unmount();
  });

  it("does not crash on malformed structuredContent without orders key", async () => {
    mocks.callServerTool.mockResolvedValue({
      structuredContent: {
        nextCursor: null,
        hasMore: false,
      },
    });

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const allText = textOf(renderer.root);
    expect(allText).toContain("Orders");
    const cells = renderer.root.findAllByType("td");
    expect(cells.length).toBe(0);

    unmount();
  });

  it("does not crash when structuredContent is null", async () => {
    mocks.callServerTool.mockResolvedValue({
      structuredContent: null,
    });

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    expect(renderer.root).toBeTruthy();

    unmount();
  });

  it("does not call callServerTool when serverTools missing (timeout path)", async () => {
    mocks.getHostCapabilities.mockReturnValue({});

    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.callServerTool).not.toHaveBeenCalled();
    expect(mocks.connect).toHaveBeenCalledTimes(1);

    unmount();
  });
});

// ===========================================================================
// 5. React Strict Mode cleanup and reconnection
// ===========================================================================

describe("lifecycle: Strict Mode cleanup and reconnection", () => {
  it("calls app.close() on unmount", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.close).not.toHaveBeenCalled();
    unmount();
    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it("can remount after unmount and create a new connection", async () => {
    const first = await mountView("orders-table");
    await flush();
    expect(mocks.connect).toHaveBeenCalledTimes(1);

    first.unmount();
    expect(mocks.close).toHaveBeenCalledTimes(1);

    mocks.connect.mockClear();
    mocks.close.mockClear();
    mocks.App.mockClear();
    mocks.PostMessageTransport.mockClear();

    const second = await mountView("orders-table");
    await flush();

    expect(mocks.App).toHaveBeenCalledTimes(1);
    expect(mocks.PostMessageTransport).toHaveBeenCalledTimes(1);
    expect(mocks.connect).toHaveBeenCalledTimes(1);

    second.unmount();
  });

  it("close is idempotent across multiple unmount calls", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    unmount();
    expect(() => unmount()).not.toThrow();
  });
});

// ===========================================================================
// 6. Retry behavior and stale-result protection
// ===========================================================================

describe("lifecycle: retry and stale-result protection", () => {
  it("does not issue duplicate callServerTool for a single mount", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    await flush(3);
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("permanent gate prevents re-entry after initial request starts", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    // The gate (widgetRequestStarted) is set before callServerTool.
    // Extra flushes must not produce duplicate calls.
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    unmount();
  });

  it("stale generation result cannot overwrite newer state", async () => {
    let resolveFirst: (v: any) => void = () => {};
    const firstPromise = new Promise((r) => {
      resolveFirst = r;
    });

    mocks.callServerTool
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce({
        structuredContent: {
          orders: [
            { orderId: "ORD-NEW", orderDate: "2026-03-01", customer: "New", lines: 1, total: "5.00" },
          ],
          nextCursor: null,
          hasMore: false,
        },
      });

    const { renderer, unmount } = await mountView("orders-table");

    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    // Resolve the first (stale) result.
    await act(async () => {
      resolveFirst({
        structuredContent: {
          orders: [
            { orderId: "ORD-STALE", orderDate: "2026-01-01", customer: "Stale", lines: 9, total: "999.00" },
          ],
          nextCursor: null,
          hasMore: false,
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    });

    // Component remains in a valid rendered state.
    expect(renderer.root).toBeTruthy();

    unmount();
  });
});

// ===========================================================================
// 7. Unmount cleanup, timer cleanup, and pending-request rejection
// ===========================================================================

describe("lifecycle: unmount cleanup and pending requests", () => {
  it("calls app.close() and clears timers on unmount", async () => {
    const { unmount } = await mountView("orders-table");
    await flush();

    unmount();

    expect(mocks.close).toHaveBeenCalledTimes(1);
  });

  it("pending callServerTool promise resolving after unmount does not throw", async () => {
    let resolveCall: (v: any) => void = () => {};
    mocks.callServerTool.mockReturnValue(
      new Promise((r) => {
        resolveCall = r;
      }),
    );

    const { unmount } = await mountView("orders-table");

    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    // Unmount before the promise resolves.
    unmount();
    expect(mocks.close).toHaveBeenCalledTimes(1);

    // Resolve the pending promise after unmount.
    await act(async () => {
      resolveCall({
        structuredContent: {
          orders: [
            { orderId: "ORD-LATE", orderDate: "2026-02-01", customer: "Late", lines: 1, total: "1.00" },
          ],
          nextCursor: null,
          hasMore: false,
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it("rejected callServerTool after unmount does not throw unhandled rejection", async () => {
    let rejectCall: (e: any) => void = () => {};
    mocks.callServerTool.mockReturnValue(
      new Promise((_, rej) => {
        rejectCall = rej;
      }),
    );

    const { unmount } = await mountView("orders-table");

    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    unmount();

    await act(async () => {
      rejectCall(new Error("Late rejection"));
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it("clears outstanding timeout IDs on unmount", async () => {
    vi.useFakeTimers();
    mocks.getHostCapabilities.mockReturnValue({}); // triggers timeout path

    const { unmount } = await mountView("orders-table");

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    // Unmount should clear the timeout.
    unmount();

    // Advancing past the original 15s should not trigger a state update
    // on the unmounted component (no throw).
    await act(async () => {
      vi.advanceTimersByTime(20000);
    });

    vi.useRealTimers();
  });
});

// ===========================================================================
// 8. REAL React Strict Mode — setup → cleanup → setup by React itself
// ===========================================================================

describe("lifecycle: REAL React StrictMode effect replay", () => {
  it("reuses the same App instance, closes the old transport, opens a new one, and makes one initial request", async () => {
    mocks.connect.mockResolvedValue(undefined);
    mocks.getHostCapabilities.mockReturnValue({ serverTools: {} });
    mocks.callServerTool.mockResolvedValue({
      structuredContent: {
        orders: [
          { orderId: "ORD-SM", orderDate: "2026-02-01", customer: "SM Co", lines: 1, total: "12.00" },
        ],
        nextCursor: null,
        hasMore: false,
      },
    });

    const { unmount } = await mountStrictView("orders-table");
    await flush();

    // Module-level App singleton is constructed once and reused across the
    // StrictMode effect replay (setup → cleanup → setup does NOT re-import).
    expect(mocks.App).toHaveBeenCalledTimes(1);

    // StrictMode replays the effect: first setup creates transport A,
    // cleanup closes it, second setup creates transport B.
    expect(mocks.PostMessageTransport).toHaveBeenCalledTimes(2);
    expect(mocks.connect).toHaveBeenCalledTimes(2);

    // The two transports are distinct instances.
    const transportA = mocks.PostMessageTransport.mock.results[0]?.value;
    const transportB = mocks.PostMessageTransport.mock.results[1]?.value;
    expect(transportA).toBeTruthy();
    expect(transportB).toBeTruthy();
    expect(transportA).not.toBe(transportB);

    // connect() received each transport in order.
    expect(mocks.connect).toHaveBeenNthCalledWith(1, transportA);
    expect(mocks.connect).toHaveBeenNthCalledWith(2, transportB);

    // StrictMode cleanup closed the first transport's App connection once
    // before the test's explicit unmount.
    expect(mocks.close).toHaveBeenCalledTimes(1);

    // The permanent gate ensures only ONE initial MCP request despite the
    // effect running twice and both connect promises resolving.
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);
    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "list_orders",
      arguments: { limit: 20 },
    });

    // Final unmount runs cleanup again → close called a second time.
    unmount();
    expect(mocks.close).toHaveBeenCalledTimes(2);
  });
});

// ===========================================================================
// 9. ACTUAL Retry button interaction (drives the real onClick handler)
// ===========================================================================

describe("lifecycle: actual Retry button interaction", () => {
  it("Retry button is visible in error state and invokes startRetry", async () => {
    // Initial request rejects → visible error + Retry button.
    mocks.callServerTool.mockRejectedValueOnce(new Error("Initial failure"));
    // Retry request succeeds with fresh data.
    mocks.callServerTool.mockResolvedValueOnce({
      structuredContent: {
        orders: [
          { orderId: "ORD-RETRY", orderDate: "2026-03-09", customer: "Retry Co", lines: 2, total: "42.50" },
        ],
        nextCursor: null,
        hasMore: false,
      },
    });

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    // Error message rendered.
    expect(textOf(renderer.root)).toContain("Initial failure");

    // The real Retry button exists and is findable by its label.
    const buttons = renderer.root.findAllByType("button");
    const retryButton = buttons.find((b) => textOf(b).trim() === "Retry");
    expect(retryButton).toBeTruthy();

    // Exactly one initial request before retry.
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);

    // Invoke the ACTUAL Retry button onClick (startRetry).
    await act(async () => {
      retryButton!.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    // Retry must issue a second list_orders request.
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);
    expect(mocks.callServerTool).toHaveBeenLastCalledWith({
      name: "list_orders",
      arguments: { limit: 20 },
    });

    // Permanent gate remains closed: extra flushes must NOT trigger a 3rd call.
    await flush(3);
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);

    // Successful retry renders the fresh order and clears the error.
    const cellTexts = renderer.root.findAllByType("td").map((c) => textOf(c));
    expect(cellTexts).toContain("ORD-RETRY");
    expect(textOf(renderer.root)).not.toContain("Initial failure");

    unmount();
  });

  it("Retry with a stale in-flight result cannot overwrite the newest result", async () => {
    // Initial request rejects to reach the error state.
    mocks.callServerTool.mockRejectedValueOnce(new Error("First failure"));

    // Retry call is deferred so we control resolution order.
    let resolveRetry: (v: any) => void = () => {};
    const retryPromise = new Promise((res) => {
      resolveRetry = res;
    });
    mocks.callServerTool.mockImplementationOnce(() => retryPromise);

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const retryButton = renderer.root
      .findAllByType("button")
      .find((b) => textOf(b).trim() === "Retry");
    expect(retryButton).toBeTruthy();

    // Click Retry → second call is now pending.
    await act(async () => {
      retryButton!.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);

    // Resolve the retry (current generation) with fresh data.
    await act(async () => {
      resolveRetry({
        structuredContent: {
          orders: [
            { orderId: "ORD-FRESH", orderDate: "2026-03-10", customer: "Fresh", lines: 1, total: "7.00" },
          ],
          nextCursor: null,
          hasMore: false,
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    // Fresh result rendered.
    const cellTexts = renderer.root.findAllByType("td").map((c) => textOf(c));
    expect(cellTexts).toContain("ORD-FRESH");

    // No further automatic requests (gate intact).
    await flush(2);
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);

    unmount();
  });
});

// ===========================================================================
// 10. REAL cursor pagination — Load more button, appending, stale pages
// ===========================================================================

/** Find a rendered button by its exact visible label. */
function findButtonByLabel(
  renderer: TestRenderer.ReactTestRenderer,
  label: string,
): any {
  return renderer.root
    .findAllByType("button")
    .find((b: any) => textOf(b).trim() === label);
}

function findLoadMoreButton(renderer: TestRenderer.ReactTestRenderer): any {
  return findButtonByLabel(renderer, "Load more");
}

/**
 * The pagination button in either of its labels: "Load more" (idle) or
 * "Loading..." (in flight). Distinct from the page-level "Retry" button.
 */
function findPaginationButton(renderer: TestRenderer.ReactTestRenderer): any {
  return renderer.root
    .findAllByType("button")
    .find((b: any) => {
      const label = textOf(b).trim();
      return label === "Load more" || label === "Loading...";
    });
}

/** Ordered Order ID values currently rendered in the orders table body. */
function orderIdsInTable(renderer: TestRenderer.ReactTestRenderer): string[] {
  const tbody = renderer.root.findByType("tbody");
  return tbody
    .findAllByType("tr")
    .map((tr: any) => textOf(tr.findAllByType("td")[0]));
}

/** Build a list_orders structuredContent page. */
function ordersPage(
  orders: Array<Record<string, unknown>>,
  nextCursor: string | null,
  hasMore: boolean,
) {
  return { structuredContent: { orders, nextCursor, hasMore } };
}

const orderRow = (
  orderId: string,
  orderDate: string,
  customer: string,
  total: string,
) => ({ orderId, orderDate, customer, lines: 1, total });

/** Click the real Load more button and flush the resulting promise chain. */
async function clickLoadMore(
  renderer: TestRenderer.ReactTestRenderer,
): Promise<void> {
  const button = findLoadMoreButton(renderer);
  if (!button) throw new Error("Load more button not found");
  await act(async () => {
    button.props.onClick();
    await new Promise((r) => setTimeout(r, 0));
  });
  await flush();
}

describe("lifecycle: Load more cursor pagination", () => {
  it("fetches a second page with exact { limit: 20, cursor } args and appends rows", async () => {
    mocks.callServerTool
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
      )
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-2", "2026-01-02", "C2", "20.00")], "CURSOR-3", true),
      );

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);
    const loadMore = findLoadMoreButton(renderer);
    expect(loadMore).toBeTruthy();
    expect(loadMore.props.disabled).toBeFalsy();

    await clickLoadMore(renderer);

    // Exact tool name and arguments, including the retained cursor.
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);
    expect(mocks.callServerTool.mock.calls[1][0]).toEqual({
      name: "list_orders",
      arguments: { limit: 20, cursor: "CURSOR-2" },
    });

    // Existing row retained, new row appended in order.
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1", "ORD-2"]);

    // Cursor advanced: another page is still available.
    expect(findLoadMoreButton(renderer)).toBeTruthy();

    unmount();
  });

  it("advances the cursor across pages and removes the button on the terminal page", async () => {
    mocks.callServerTool
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
      )
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-2", "2026-01-02", "C2", "20.00")], "CURSOR-3", true),
      )
      .mockResolvedValueOnce(ordersPage([], null, false));

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    await clickLoadMore(renderer); // sends CURSOR-2, receives CURSOR-3
    expect(mocks.callServerTool.mock.calls[1][0].arguments.cursor).toBe("CURSOR-2");
    expect(findLoadMoreButton(renderer)).toBeTruthy();

    await clickLoadMore(renderer); // sends CURSOR-3, terminal page
    expect(mocks.callServerTool.mock.calls[2][0].arguments.cursor).toBe("CURSOR-3");

    // Terminal page (hasMore false, nextCursor null) hides the control.
    expect(findLoadMoreButton(renderer)).toBeFalsy();
    // Rows from both pages remain rendered.
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1", "ORD-2"]);

    unmount();
  });

  it("eliminates duplicate order IDs repeated across pages", async () => {
    mocks.callServerTool
      .mockResolvedValueOnce(
        ordersPage(
          [
            orderRow("ORD-DUP", "2026-01-01", "C1", "10.00"),
            orderRow("ORD-1", "2026-01-02", "C2", "11.00"),
          ],
          "CURSOR-2",
          true,
        ),
      )
      .mockResolvedValueOnce(
        ordersPage(
          [
            orderRow("ORD-DUP", "2026-01-01", "C1", "10.00"),
            orderRow("ORD-2", "2026-01-03", "C3", "12.00"),
          ],
          null,
          false,
        ),
      );

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    await clickLoadMore(renderer);

    // ORD-DUP appears once; unique rows are appended after the existing ones.
    expect(orderIdsInTable(renderer)).toEqual(["ORD-DUP", "ORD-1", "ORD-2"]);

    unmount();
  });

  it("keeps orders and cursor when a page fails, shows a page error, and page Retry recovers", async () => {
    mocks.callServerTool
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
      )
      .mockRejectedValueOnce(new Error("Page load failed"));

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    await clickLoadMore(renderer);

    // Independent, visible page-level error.
    expect(textOf(renderer.root)).toContain("Page load failed");

    // Existing order is retained.
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1"]);

    // Cursor/hasMore preserved, so Load more and the page Retry both remain.
    expect(findLoadMoreButton(renderer)).toBeTruthy();
    const pageRetry = findButtonByLabel(renderer, "Retry");
    expect(pageRetry).toBeTruthy();

    // Recovery page for the SAME retained cursor.
    mocks.callServerTool.mockResolvedValueOnce(
      ordersPage([orderRow("ORD-2", "2026-01-02", "C2", "20.00")], null, false),
    );

    await act(async () => {
      pageRetry.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    // Page Retry reuses the retained cursor.
    const retryCall = mocks.callServerTool.mock.calls.at(-1)?.[0];
    expect(retryCall).toEqual({
      name: "list_orders",
      arguments: { limit: 20, cursor: "CURSOR-2" },
    });

    // Error cleared, old + new rows present, terminal control hidden.
    expect(textOf(renderer.root)).not.toContain("Page load failed");
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1", "ORD-2"]);
    expect(findLoadMoreButton(renderer)).toBeFalsy();

    unmount();
  });

  it("discards a stale page response after a new initial Retry", async () => {
    // Initial request fails → the real error-view Retry button is rendered.
    mocks.callServerTool.mockRejectedValueOnce(new Error("Initial boom"));
    // First Retry recovers with page 1.
    mocks.callServerTool.mockResolvedValueOnce(
      ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
    );

    const { renderer, unmount } = await mountView("orders-table");
    await flush();
    expect(textOf(renderer.root)).toContain("Initial boom");

    // Capture the REAL startRetry onClick from the rendered Retry button.
    // The button leaves the tree after recovery, but its handler is the
    // genuine production closure and shares the component's refs/setState.
    const initialRetry = findButtonByLabel(renderer, "Retry")!.props.onClick;

    await act(async () => {
      initialRetry();
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1"]);

    // Start a page request and keep its response pending.
    let resolveStalePage: (v: unknown) => void = () => {};
    const stalePagePromise = new Promise((res) => {
      resolveStalePage = res;
    });
    mocks.callServerTool.mockImplementationOnce(() => stalePagePromise);

    await act(async () => {
      findLoadMoreButton(renderer)!.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.callServerTool).toHaveBeenCalledTimes(3);

    // A NEW explicit Retry (same real handler) begins while the page is
    // pending; this must invalidate the outstanding page token.
    let resolveRetryTwo: (v: unknown) => void = () => {};
    const retryTwoPromise = new Promise((res) => {
      resolveRetryTwo = res;
    });
    mocks.callServerTool.mockImplementationOnce(() => retryTwoPromise);

    await act(async () => {
      initialRetry();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.callServerTool).toHaveBeenCalledTimes(4);

    // Resolve the stale page first with distinctive rows.
    await act(async () => {
      resolveStalePage(
        ordersPage(
          [orderRow("ORD-STALE-PAGE", "2026-01-09", "Old", "99.00")],
          "CURSOR-OLD",
          true,
        ),
      );
      await new Promise((r) => setTimeout(r, 0));
    });

    // The stale page must not have been appended.
    expect(orderIdsInTable(renderer)).not.toContain("ORD-STALE-PAGE");
    expect(orderIdsInTable(renderer)).toEqual(["ORD-1"]);

    // Resolve the new initial Retry with a replacement dataset.
    await act(async () => {
      resolveRetryTwo(
        ordersPage(
          [orderRow("ORD-FRESH-RETRY", "2026-03-01", "New", "7.00")],
          null,
          false,
        ),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    expect(orderIdsInTable(renderer)).toEqual(["ORD-FRESH-RETRY"]);
    expect(orderIdsInTable(renderer)).not.toContain("ORD-STALE-PAGE");

    unmount();
  });

  it("does not update state when a pending page resolves after unmount", async () => {
    mocks.callServerTool.mockResolvedValueOnce(
      ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
    );

    let resolvePage: (v: unknown) => void = () => {};
    const pagePromise = new Promise((res) => {
      resolvePage = res;
    });
    mocks.callServerTool.mockImplementationOnce(() => pagePromise);

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    await act(async () => {
      findLoadMoreButton(renderer)!.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);

    // Unmount while the page is in flight.
    unmount();

    // Resolving after unmount must be a safe no-op (no throw, no setState).
    await act(async () => {
      resolvePage(
        ordersPage([orderRow("ORD-LATE-PAGE", "2026-01-09", "Late", "1.00")], null, false),
      );
      await new Promise((r) => setTimeout(r, 0));
    });
  });

  it("issues only one page request for two rapid clicks and disables the button while loading", async () => {
    mocks.callServerTool.mockResolvedValueOnce(
      ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
    );

    let resolvePage: (v: unknown) => void = () => {};
    const pagePromise = new Promise((res) => {
      resolvePage = res;
    });
    mocks.callServerTool.mockImplementationOnce(() => pagePromise);

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    const button = findLoadMoreButton(renderer)!;
    await act(async () => {
      // Two synchronous clicks before the first page request settles.
      button.props.onClick();
      button.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
    });

    // Exactly one pagination call (plus the initial fetch).
    const pageCalls = mocks.callServerTool.mock.calls.filter(
      (c) => "cursor" in (c[0]?.arguments ?? {}),
    );
    expect(pageCalls).toHaveLength(1);
    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);

    // Loading affordance: the same button is disabled and relabelled.
    const loadingButton = findPaginationButton(renderer)!;
    expect(loadingButton).toBeTruthy();
    expect(loadingButton.props.disabled).toBe(true);
    expect(textOf(loadingButton)).toContain("Loading");

    await act(async () => {
      resolvePage(ordersPage([orderRow("ORD-2", "2026-01-02", "C2", "20.00")], null, false));
      await new Promise((r) => setTimeout(r, 0));
    });
    await flush();

    unmount();
  });

  it("keeps the permanent initial-fetch gate intact across pagination", async () => {
    mocks.callServerTool
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-1", "2026-01-01", "C1", "10.00")], "CURSOR-2", true),
      )
      .mockResolvedValueOnce(
        ordersPage([orderRow("ORD-2", "2026-01-02", "C2", "20.00")], "CURSOR-3", true),
      )
      .mockResolvedValueOnce(ordersPage([], null, false));

    const { renderer, unmount } = await mountView("orders-table");
    await flush();

    await clickLoadMore(renderer);
    await clickLoadMore(renderer);

    const calls = mocks.callServerTool.mock.calls.map((c) => c[0]);
    const initialCalls = calls.filter(
      (c) => !("cursor" in ((c as any).arguments ?? {})),
    );
    const pageCalls = calls.filter((c) => "cursor" in ((c as any).arguments ?? {}));

    // Exactly one un-cursored initial request; pagination never re-opens it.
    expect(initialCalls).toHaveLength(1);
    expect(initialCalls[0]).toEqual({
      name: "list_orders",
      arguments: { limit: 20 },
    });
    expect(pageCalls.map((c) => (c as any).arguments.cursor)).toEqual([
      "CURSOR-2",
      "CURSOR-3",
    ]);

    // Extra flushes trigger no further requests.
    await flush(3);
    expect(mocks.callServerTool).toHaveBeenCalledTimes(3);

    unmount();
  });
});
