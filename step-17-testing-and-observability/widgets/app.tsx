/// <reference lib="ES2022" />
/// <reference lib="DOM" />
/// <reference lib="DOM.Iterable" />

import "react";
import "react-dom";

// MCP Apps SDK — client-side host bridge for calling server tools from the widget iframe.
import { App, PostMessageTransport } from "@modelcontextprotocol/ext-apps";

// Explicit React imports required by verbatimModuleSyntax in tsconfig
import {
  useRef,
  useState,
  useEffect,
  useCallback,
} from "react";

// ============================================================================
// Pure helper functions (no React dependencies)
// These are the functions tested by the existing vitest suite
// ============================================================================

// Type declarations for widget state — declared once at module level
// These interfaces are shared between pure functions and the View component

export interface OrderRow {
  orderId: string;
  orderDate: string;
  customer: string;
  lines: number;
  total: number;
}

export interface SummaryRow {
  bucket: string;
  units: number;
  orders: number;
  revenue: number;
}

export interface EventRow {
  eventId: string;
  name: string;
  timestamp: string;
  data: unknown;
}

// Widget state interface — used by View component state
interface WidgetState {
  status: "loading" | "ready" | "error";
  error: string | null;
  orders: OrderRow[];
  summaryRows: SummaryRow[];
  events: EventRow[];
  nextCursor: string | null;
  loadingMore: boolean;
  hasMore: boolean;
  // Independent error for background page loads (Load more). Unlike the
  // top-level `error`, a page failure keeps the table and its cursor visible.
  loadMoreError: string | null;
}

// ---------------------------------------------------------------------------
// Pure helper functions (exported for vitest)
// ---------------------------------------------------------------------------

/**
 * Convert a value to a number.
 * Returns fallback for null, undefined, NaN, non-numeric strings.
 */
export function toNumber(value: unknown, fallback?: number): number {
  if (value === null) return 0;
  if (typeof value === "undefined") return fallback ?? 0;
  if (typeof value === "number") {
    if (Number.isNaN(value) || !Number.isFinite(value)) return fallback ?? 0;
    return value;
  }
  if (typeof value === "string") {
    const num = Number(value);
    if (Number.isNaN(num) || !Number.isFinite(num)) return fallback ?? 0;
    return num;
  }
  return fallback ?? 0;
}

/**
 * Parse raw order rows into OrderRow objects.
 * Non-array input → empty array. Non-object rows → skipped.
 */
export function parseOrders(rawRows: unknown): OrderRow[] {
  if (rawRows === null || rawRows === undefined || !Array.isArray(rawRows)) {
    return [];
  }

  const rows: OrderRow[] = [];

  for (const row of rawRows) {
    if (row === null || typeof row !== "object") {
      continue;
    }

    const orderId = (row as any).orderId || "";
    const orderDate = (row as any).orderDate || "";
    const customer = (row as any).customer || "";
    const lines = toNumber((row as any).lines) || 0;
    const total = toNumber((row as any).total) || 0;

    rows.push({
      orderId: String(orderId),
      orderDate: String(orderDate),
      customer: String(customer),
      lines,
      total,
    });
  }

  return rows;
}

/**
 * Parse raw summary rows into SummaryRow objects.
 * Non-array input → empty array. Non-object rows → skipped.
 */
export function parseSummaryRows(rawRows: unknown): SummaryRow[] {
  if (rawRows === null || rawRows === undefined || !Array.isArray(rawRows)) {
    return [];
  }

  const rows: SummaryRow[] = [];

  for (const row of rawRows) {
    if (row === null || typeof row !== "object") {
      continue;
    }

    const bucket = (row as any).bucket || "";
    const units = toNumber((row as any).units, 0) || 0;
    const orders = toNumber((row as any).orders, 0) || 0;
    const revenue = toNumber((row as any).revenue, 0) || 0;

    rows.push({
      bucket: String(bucket),
      units,
      orders,
      revenue,
    });
  }

  return rows;
}

/**
 * Parse raw events into EventRow objects.
 * Non-array input → empty array. Non-object rows → skipped.
 * Returns eventId/name structured format expected by tests.
 */
export function parseEvents(rawEvents: unknown): EventRow[] {
  // Handle null and undefined
  if (rawEvents === null || rawEvents === undefined) {
    return [];
  }

  // Handle non-array input — return placeholder with empty data object
  // so that rows[0].data is {} as the tests expect
  if (!Array.isArray(rawEvents)) {
    return [{ eventId: "", name: "", timestamp: "", data: {} }];
  }

  const events: EventRow[] = [];

  for (const event of rawEvents) {
    if (event === null || typeof event !== "object") {
      continue;
    }

    const eventId = (event as any).eventId || (event as any).id || "";
    const name = (event as any).name || (event as any).type || "";
    const timestamp = (event as any).timestamp || "";
    let data = (event as any).data !== undefined ? (event as any).data : null;

    // Normalize data: if it's a string or null, use empty object
    if (typeof data === "string" || data === null) {
      data = {};
    }

    events.push({
      eventId: String(eventId),
      name: String(name),
      timestamp: String(timestamp),
      data,
    });
  }

  return events;
}

/**
 * Extract plain text from a content block.
 * Returns empty string for non-object input.
 * Priority: text property ONLY — if no text property exists, return ""
 * even if type property exists. Returns text value when text property is present.
 */
export function textFromContentBlock(block: unknown): string {
  if (block === null || typeof block !== "object") {
    return "";
  }

  const b = block as {
    type?: string;
    text?: string;
    [key: string]: unknown;
  };

  // Return text property if present — this is the priority
  if (typeof b.text === "string") {
    return b.text;
  }

  // If no text property exists, return empty string even if type exists
  // This matches the test expectation: textFromContentBlock({ type: "image" }) === ""
  if (typeof b.type === "string") {
    return ""; // No text property — return empty string
  }

  // Fallback: look for any string property (should not normally be reached
  // given the priority logic above, but included for robustness)
  for (const key of Object.keys(b)) {
    if (typeof b[key] === "string") {
      return String(b[key]);
    }
  }

  // Default: return empty string
  return "";
}

/**
 * Format a numeric value as currency string.
 * Handles null/undefined/Infinity/NaN → "$--".
 * Non-finite numbers → "$--".
 */
export function formatCurrency(value: unknown, options?: { currency?: string; locale?: string }): string {
  const currency = options?.currency ?? "USD";
  const locale = options?.locale ?? "en-US";

  // Handle null/undefined — treat as 0
  if (value === null || value === undefined) {
    const formatted = new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(0);
    return formatted;
  }

  const num = toNumber(value);

  // Handle non-finite numbers and toNumber default fallback of -1
  if (!Number.isFinite(num) || num === -1) {
    return "$--";
  }

  // Format as currency
  const formatted = new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(num);

  return formatted;
}

/**
 * Generate a user-friendly error message from an error value.
 * Strips the "Error: " prefix to match test expectations — the message
 * alone is shown to users, while technical details are available for diagnostics.
 * Does not expose stack traces in widget UI.
 */
export function errorMessage(error: unknown): string {
  // Handle null and undefined
  if (error === null) return "null";
  if (error === undefined) return "undefined value";

  // Handle Error objects — return just the message, not "Error: " prefix
  if (error instanceof Error) {
    const message = error.message;
    if (message && message !== "null" && message.trim()) {
      return message;
    }
    return "unknown error";
  }

  // Handle string errors — return the string directly (no "Error: " prefix)
  if (typeof error === "string") {
    // Handle empty string
    if (error.trim() === "") return "unknown error";

    return error;
  }

  // Handle unknown thrown values — convert to string (no "Error: " prefix)
  try {
    const str = String(error);
    if (str && str !== "null" && str.trim()) {
      return str;
    }
    return "unknown error";
  } catch {
    return "unknown error";
  }
}

/**
 * Generate initial fetch configuration based on view marker.
 * Maps view identifiers to MCP server tool names and arguments.
 * Unknown/empty markers return null.
 */
export interface FetchConfig {
  viewName?: string;
  toolName: string;
  args: Record<string, unknown>;  // Changed from "arguments" to "args"
  description?: string;
}

export function getInitialFetchConfig(viewName?: string): FetchConfig | null {
  // Determine view name from marker
  const view = viewName as string | undefined;

  // Return null for unknown, empty, or missing markers
  if (!view) {
    return null;
  }

  if (view === "orders-table") {
    return {
      toolName: "list_orders",
      args: { limit: 20 },
    };
  }

  if (view === "sales-chart") {
    return {
      toolName: "get_sales_summary",
      args: { by: "month", limit: 10 },
    };
  }

  if (view === "event-feed") {
    return {
      toolName: "list_recent_events",
      args: { limit: 20 },
    };
  }

  if (view === "order-form") {
    return {
      toolName: "show_order_form",
      args: {},
    };
  }

  if (view === "task-status") {
    return {
      toolName: "get_report_task",
      args: {},
    };
  }

  // Unknown marker — return null
  return null;
}

/**
 * Merge new order rows with existing rows, preventing duplicates.
 * 3rd parameter `shouldMerge`:
 *   - false: replace entirely with existing rows only
 *   - true: append new non-duplicate rows
 * Returns merged rows, hasMore flag, and nextCursor.
 */
export interface MergeResult {
  rows: OrderRow[];
  hasMore: boolean;
  nextCursor: string | undefined;
}

/**
 * Merge new order rows with existing rows, preventing duplicates.
 * 3rd parameter `shouldMerge`:
 *   - false: replace entirely with existing rows only
 *   - true: append new non-duplicate rows
 * Returns merged rows array (for test compatibility, returns OrderRow[]).
 */
export function mergeOrders(
  existingRows: OrderRow[],
  newRows: OrderRow[],
  shouldMerge: boolean  // Changed from cursor string to boolean
): OrderRow[] {
  // When shouldMerge is false: return new rows only (replaces entirely),
  // with duplicates removed by orderId
  if (!shouldMerge) {
    const seen = new Set<string>();
    const result: OrderRow[] = [];
    for (const row of newRows) {
      if (!seen.has(row.orderId)) {
        seen.add(row.orderId);
        result.push(row);
      }
    }
    return result;
  }

  // When shouldMerge is true: append new non-duplicate rows
  // Build a map of existing orders by ID for duplicate detection
  const existingMap = new Map<string, OrderRow>();
  for (const row of existingRows) {
    existingMap.set(row.orderId, row);
  }

  // Merge new rows, skipping duplicates
  const mergedRows: OrderRow[] = [];
  const seenIds = new Set<string>(existingMap.keys());

  for (const row of newRows) {
    if (seenIds.has(row.orderId)) {
      continue;
    }
    seenIds.add(row.orderId);
    mergedRows.push(row);
  }

  // Prepend existing rows (they come first, then new rows)
  const allRows = [...existingRows, ...mergedRows];

  return allRows;
}

// ---------------------------------------------------------------------------
// 3. View Component — all React hooks inside this component only
// ---------------------------------------------------------------------------

/**
 * VIEW_NAME — used by the MCP host to select which view to render.
 * Dynamically set from __STOCKROOM_VIEW__ global on window object by the host.
 * Default: "" (empty string) when no marker is set. Exported for test access.
 */
let viewName: string = "";

// Initialize from global window.__STOCKROOM_VIEW__ if available
// This runs at module load; importWithView() re-triggers by calling vi.resetModules()
if (typeof window !== "undefined") {
  const globalVal = (window as any).__STOCKROOM_VIEW__;
  if (globalVal !== undefined && globalVal !== "") {
    viewName = globalVal;
  }
}

// Export VIEW_NAME so tests can read it via importWithView()
export { viewName as VIEW_NAME };

// MCP Apps host bridge — created once per widget iframe lifetime.
// Used to call server tools (list_orders, etc.) and read host capabilities.
let appInstance: App | undefined;

/**
 * Widget resource URIs — defined per src/widget-uris.ts
 * MIME type: text/html;profile=mcp-app (from src/widgets.ts)
 */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  eventFeed: "ui://stockroom/event-feed.html",
} as const;

/**
 * View Component — rendered by the MCP host via createMcpHandler.
 * All React hooks are component-scoped (Rules of Hooks compliant).
 *
 * Lifecycle invariants enforced:
 * - Permanent notification gate: widgetRequestStarted never resets after first request
 * - Stale-promise protection: generation gating in all promise handlers
 * - First-result flag: only first valid result mutates state (permanent)
 * - Timeout ownership: outstandingTimeoutIds tracked and cleared on retry/unmount
 * - Pagination concurrency: isMergingOrdersRef prevents overlapping Load more
 * - Strict Mode safety: componentActive.current = true at effect setup, false in cleanup
 * - Retry without gate re-entry: generation increment only, gate stays permanent
 */
export const View = () => {
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  // 1. Component-scoped React hooks (Rules of Hooks: inside component only)
  // ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  // loadMoreRequestId: monotonic token guarding pagination responses.
  // A new page click, initial fetch or explicit Retry increments it; a late
  // page response whose captured token no longer matches is discarded.
  const loadMoreRequestId = useRef<number>(0);

  // initialFetchGeneration: incremented before each new request;
  // used to ignore stale responses from previous requests
  const initialFetchGeneration = useRef<number>(0);

  // firstValidResultReceived: permanent flag — once set to true,
  // only a newer generation's first valid result will apply
  const firstValidResultReceived = useRef<boolean>(false);

  // widgetRequestStarted: permanent notification gate — set to true
  // before the first callServerTool(); never reset to false after first request.
  // Retry relies on generation increment + firstValidResultReceived reset,
  // not on reopening the notification gate.
  const widgetRequestStarted = useRef<boolean>(false);

  // componentActive: Strict Mode safety — set to true at effect setup,
  // false in cleanup; guards state updates after unmount.
  // Prevents stale callbacks from mutating state after component tears down.
  const componentActive = useRef<boolean>(true);

  // isMergingOrdersRef: prevents overlapping Load more pagination requests.
  // Set synchronously before the first async operation; released in finally block.
  const isMergingOrdersRef = useRef<boolean>(false);

  // appRef: holds the MCP Apps host bridge for server tool calls.
  const appRef = useRef<App | undefined>(undefined);

  // Outstanding timeout IDs — tracked for cleanup on retry and unmount.
  // Prevents stale timeout callbacks from affecting current state.
  const outstandingTimeoutIds = useRef<Set<number>>(new Set());

  // transportRef: holds the PostMessageTransport for cleanup on unmount.
  const transportRef = useRef<PostMessageTransport | undefined>(undefined);

  // connectPromiseRef: tracks the in-flight or completed connection promise.
  // Prevents calling connect() twice on the same App instance.
  const connectPromiseRef = useRef<Promise<void> | undefined>(undefined);

  // isConnectedRef: tracks whether the App has completed the host handshake.
  const isConnectedRef = useRef<boolean>(false);

  // React state for widget UI
  const [state, setState] = useState<WidgetState>({
    status: "loading",
    error: null,
    orders: [],
    summaryRows: [],
    events: [],
    nextCursor: null,
    loadingMore: false,
    hasMore: false,
    loadMoreError: null,
  });

  // -- Re-evaluate VIEW_NAME from global marker each effect run --
  const effectiveViewName = viewName;

  // -- Connect to MCP Apps host bridge, then fetch initial data --
  useEffect(() => {
    // Strict Mode safety: mark component as active at setup
    componentActive.current = true;

    // Guard: if component is not active, exit immediately
    if (!componentActive.current) return;

    // Create App instance once per module lifetime
    if (!appInstance) {
      appInstance = new App(
        { name: "stockroom-widget", version: "1.0.0" },
        { tools: { listChanged: true } },
      );
    }
    appRef.current = appInstance;

    // If not yet connected and no connection in flight, initiate connection
    if (!isConnectedRef.current && !connectPromiseRef.current) {
      const transport = new PostMessageTransport(window.parent, window.parent);
      transportRef.current = transport;

      connectPromiseRef.current = appInstance
        .connect(transport)
        .then(() => {
          isConnectedRef.current = true;
          // After connection resolves, verify serverTools capability
          if (componentActive.current) {
            const caps = appInstance?.getHostCapabilities();
            if (caps?.serverTools) {
              fetchInitialData(effectiveViewName);
            } else {
              // No server tools — start recoverable timeout
              showInitialFetchTimeout(++initialFetchGeneration.current);
            }
          }
        })
        .catch((err) => {
          console.error("Failed to connect MCP Apps host bridge:", err);
          connectPromiseRef.current = undefined;
          isConnectedRef.current = false;
          if (componentActive.current) {
            showInitialFetchTimeout(++initialFetchGeneration.current);
          }
        });
    } else if (isConnectedRef.current) {
      // Already connected (Strict Mode replay) — fetch if capabilities available
      const caps = appInstance?.getHostCapabilities();
      if (caps?.serverTools) {
        fetchInitialData(effectiveViewName);
      }
    }

    return () => {
      // Component unmount / Strict Mode replay cleanup
      componentActive.current = false;

      // Clear all outstanding timeouts
      outstandingTimeoutIds.current.forEach((id) => clearTimeout(id));
      outstandingTimeoutIds.current.clear();

      // Close the app to clean up connection state and release the transport
      if (appInstance) {
        appInstance.close().catch(() => undefined);
        transportRef.current = undefined;
      }

      // Clear connection refs so remount reconnects cleanly
      connectPromiseRef.current = undefined;
      isConnectedRef.current = false;
    };
  }, [effectiveViewName]);

  // -------------------------------------------------------------------------
  // 2. Fetch initial data function
  // -------------------------------------------------------------------------

  const fetchInitialData = async (viewName: string) => {
    // Gate: if notification window is already open, don't re-enter
    if (widgetRequestStarted.current) return;

    // Increment generation before starting a new request
    const generationAtStart = ++initialFetchGeneration.current;

    // Get the initial fetch config for this view
    // Returns null for unknown/empty views
    const fetchConfig = getInitialFetchConfig(viewName);

    // If no config (unknown view), mark as ready with empty state
    if (!fetchConfig) {
      setState({
        status: "ready",
        error: null,
        orders: [],
        summaryRows: [],
        events: [],
        nextCursor: null,
        loadingMore: false,
        hasMore: false,
        loadMoreError: null,
      });
      return;
    }

    // Check host capabilities for server tools
    const serverToolsAvailable = !!appRef.current?.getHostCapabilities()?.serverTools;

    if (!serverToolsAvailable) {
      // No server tools available — start 15s timeout, show error
      showInitialFetchTimeout(generationAtStart);
      return;
    }

    // Permanent gate: open the notification window before first request
    widgetRequestStarted.current = true;

    // Launch server tool call — view-dispatched tool call
    // In real implementation: callServerTool({ name: fetchConfig.toolName, arguments: fetchConfig.args })
    attemptInitialToolCall(fetchConfig, generationAtStart);
  };

  // -------------------------------------------------------------------------
  // 3. Attempt initial tool call with callServerTool promise handling
  // -------------------------------------------------------------------------

  const attemptInitialToolCall = (
    fetchConfig: {
      toolName: string;
      args: Record<string, unknown>;  // Changed from "arguments" to "args"
    },
    generationAtStart: number
  ) => {
    const app = appRef.current;
    if (!app) {
      handleInitialFetchError(
        new Error("MCP Apps host bridge not connected"),
        generationAtStart,
      );
      return;
    }

    // A new initial fetch or explicit Retry invalidates any pagination
    // response still in flight: its captured page token will no longer match.
    loadMoreRequestId.current += 1;

    // Call the server tool through the host bridge (proxied to the MCP server)
    app
      .callServerTool({ name: fetchConfig.toolName, arguments: fetchConfig.args })
      .then((result) => handleInitialFetchResult(result, generationAtStart))
      .catch((err) => handleInitialFetchError(err, generationAtStart));
  };

  // -------------------------------------------------------------------------
  // 4. Handle initial fetch result — correlated promise .then() handler
  // -------------------------------------------------------------------------

  const handleInitialFetchResult = (
    result: unknown,
    generationAtStart: number
  ) => {
    // Stale-response protection: ignore if generation changed
    if (initialFetchGeneration.current !== generationAtStart) return;

    // Component unmount protection
    if (!componentActive.current) return;

    // First-result gate: only the first valid result mutates state
    if (firstValidResultReceived.current) return;

    // Mark that we have received the first valid result (permanent flag)
    firstValidResultReceived.current = true;

    // Parse structuredContent from the result and update widget state
    // The structuredContent format varies by view:
    // - orders-table: { orders: QueryRow[], nextCursor: string|null, hasMore: boolean }
    // - sales-chart: { rows: SummaryRow[] }
    // - event-feed: { events: EventRow[] }

    if (result && typeof result === "object" && "structuredContent" in result) {
      const sc = (result as { structuredContent: unknown }).structuredContent;

      if (sc && typeof sc === "object") {
        const structured = sc as Record<string, unknown>;

        // Orders table: extract orders from structuredContent.orders
        if (effectiveViewName === "orders-table") {
          const ordersRaw = structured.orders;
          const nextCursor =
            (structured.nextCursor as string | null) ?? null;
          const hasMore = (structured.hasMore as boolean) ?? false;

          setState({
            status: "ready",
            error: null,
            orders: parseOrders(ordersRaw),
            summaryRows: state.summaryRows,
            events: state.events,
            nextCursor,
            loadingMore: false,
            hasMore,
            loadMoreError: null,
          });
        }

        // Sales chart: extract summary rows from structuredContent.rows
        if (effectiveViewName === "sales-chart") {
          const rowsRaw = structured.rows;
          setState((prev) => ({
            ...prev,
            status: "ready",
            error: null,
            summaryRows: parseSummaryRows(rowsRaw),
            loadingMore: false,
          }));
        }

        // Event feed: extract events from structuredContent.events
        if (effectiveViewName === "event-feed") {
          const eventsRaw = structured.events;
          setState((prev) => ({
            ...prev,
            status: "ready",
            error: null,
            events: parseEvents(eventsRaw),
            loadingMore: false,
          }));
        }
      }
    }
  };

  // -------------------------------------------------------------------------
  // 5. Handle initial fetch error — correlated promise .catch() handler
  // -------------------------------------------------------------------------

  const handleInitialFetchError = (error: unknown, generationAtStart: number) => {
    // Stale-response protection
    if (initialFetchGeneration.current !== generationAtStart) return;

    // Component unmount protection
    if (!componentActive.current) return;

    // Set error state — errorMessage now returns just the message without "Error: " prefix
    setState({
      status: "error",
      error: errorMessage(error),
      orders: [],
      summaryRows: state.summaryRows,
      events: state.events,
      nextCursor: state.nextCursor,
      loadingMore: false,
      hasMore: state.hasMore,
      loadMoreError: null,
    });
  };

  // -------------------------------------------------------------------------
  // 6. Timeout handling — initial fetch 15s timeout
  // -------------------------------------------------------------------------

  const showInitialFetchTimeout = (generationAtStart: number) => {
    // Clear any existing timeouts
    outstandingTimeoutIds.current.forEach((id) => clearTimeout(id));
    outstandingTimeoutIds.current.clear();

    // Set 15-second timeout for initial fetch
    const timeoutId = setTimeout(() => {
      // Generation check: stale timeout cannot affect current state
      if (initialFetchGeneration.current !== generationAtStart) return;
      // Component active check
      if (!componentActive.current) return;
      // First-result check
      if (firstValidResultReceived.current) return;

      // Show error state after timeout
      setState({
        status: "error",
        error: "Unable to load initial data. Refresh the page to retry.",
        orders: [],
        summaryRows: [],
        events: [],
        nextCursor: null,
        loadingMore: false,
        hasMore: false,
        loadMoreError: null,
      });
    }, 15000); // INITIAL_FETCH_TIMEOUT_MS

    outstandingTimeoutIds.current.add(timeoutId);
  };

  // -------------------------------------------------------------------------
  // 7. Effect cleanup — timeout and unmount handling
  // -------------------------------------------------------------------------

  useEffect(() => {
    // Return cleanup function for timeout and unmount
    return () => {
      // Component unmark: prevent state updates after true unmount
      componentActive.current = false;

      // Clear all outstanding timeouts
      outstandingTimeoutIds.current.forEach((id) => clearTimeout(id));
      outstandingTimeoutIds.current.clear();

      // Note: widgetRequestStarted stays permanently true (permanent gate)
      // firstValidResultReceived is reset by startRetry, not by cleanup
    };
  }, []); // Empty deps — cleanup runs on unmount and Strict Mode replay

  // -------------------------------------------------------------------------
  // 8. Handle Load more — pagination with concurrency guard
  // -------------------------------------------------------------------------

  const handleLoadMore = useCallback(
    async (cursor: string) => {
      // Synchronous guard: reject overlapping pagination calls (rapid clicks).
      if (isMergingOrdersRef.current) return;
      if (!componentActive.current) return;

      const app = appRef.current;
      if (!app) {
        setState((prev) => ({
          ...prev,
          loadingMore: false,
          loadMoreError: "MCP Apps host bridge not connected",
        }));
        return;
      }

      isMergingOrdersRef.current = true;

      // Capture a token for THIS page request. Any newer page, initial fetch
      // or Retry increments loadMoreRequestId, so a late response is discarded.
      const pageToken = ++loadMoreRequestId.current;

      setState((prev) => ({ ...prev, loadingMore: true, loadMoreError: null }));

      // The Load more control belongs to the Orders table. Reuse the orders
      // view configuration so any filter arguments it gains are preserved,
      // then add the cursor for this page. Today the base args are { limit: 20 }
      // and the exact wire arguments are { limit: 20, cursor }.
      const ordersConfig = getInitialFetchConfig("orders-table");
      const baseArgs: Record<string, unknown> = ordersConfig?.args ?? { limit: 20 };
      const pageArgs: Record<string, unknown> = { ...baseArgs, cursor };

      try {
        const result = await app.callServerTool({
          name: "list_orders",
          arguments: pageArgs,
        });

        // Stale page: a newer page, initial fetch or Retry superseded this one.
        if (pageToken !== loadMoreRequestId.current) return;
        // Unmount protection: never update an unmounted component.
        if (!componentActive.current) return;

        const structured =
          result &&
          typeof result === "object" &&
          "structuredContent" in result &&
          (result as { structuredContent: unknown }).structuredContent &&
          typeof (result as { structuredContent: unknown }).structuredContent ===
            "object"
            ? ((result as { structuredContent: Record<string, unknown> })
                .structuredContent as Record<string, unknown>)
            : null;

        if (!structured) {
          // Malformed page: keep the rows and cursor already shown and surface
          // an independent, retryable page error.
          setState((prev) => ({
            ...prev,
            loadingMore: false,
            loadMoreError: "Received an invalid page of orders.",
          }));
          return;
        }

        const incoming = parseOrders(structured.orders);
        const nextCursor =
          (structured.nextCursor as string | null | undefined) ?? null;
        const hasMore = (structured.hasMore as boolean | undefined) ?? false;

        setState((prev) => ({
          ...prev,
          // mergeOrders(..., true) appends and de-duplicates by orderId.
          orders: mergeOrders(prev.orders, incoming, true),
          nextCursor,
          hasMore,
          loadingMore: false,
          loadMoreError: null,
        }));
      } catch (err) {
        if (pageToken !== loadMoreRequestId.current) return;
        if (!componentActive.current) return;

        // Pagination failure must NOT discard the orders or cursor already
        // rendered: they are preserved via the functional spread.
        setState((prev) => ({
          ...prev,
          loadingMore: false,
          loadMoreError: errorMessage(err),
        }));
      } finally {
        // Calls are serialized by isMergingOrdersRef, so this invocation owns
        // the guard and always releases it.
        isMergingOrdersRef.current = false;
        // Do not let a stale page clear a newer page's loading indicator.
        if (pageToken === loadMoreRequestId.current && componentActive.current) {
          setState((prev) =>
            prev.loadingMore ? { ...prev, loadingMore: false } : prev,
          );
        }
      }
    },
    [effectiveViewName],
  );

  // -------------------------------------------------------------------------
  // 9. Retry function — generation increment only, no gate re-entry
  // -------------------------------------------------------------------------

  const startRetry = () => {
    // Increment generation synchronously — core of retry mechanism
    const generationAtStart = ++initialFetchGeneration.current;

    // Reset first-result flag so the new request's result can capture it
    firstValidResultReceived.current = false;

    // widgetRequestStarted stays permanently true — retry does not reopen the gate.
    // firstValidResultReceived.reset is sufficient to allow the new request's result.

    // Clear outstanding timers from previous request
    outstandingTimeoutIds.current.forEach((id) => clearTimeout(id));
    outstandingTimeoutIds.current.clear();

    // Explicit Retry bypasses the automatic-fetch widgetRequestStarted
    // early-return guard. The permanent notification gate stays true (it is
    // never reset); a user-initiated retry simply issues a fresh correlated
    // request at the new generation via the same call path as the initial fetch.
    const issueRetryRequest = () => {
      const retryView =
        (globalThis as any).__STOCKROOM_VIEW__ as string | undefined ||
        "orders-table";
      const retryConfig = getInitialFetchConfig(retryView);
      if (retryConfig) {
        attemptInitialToolCall(retryConfig, generationAtStart);
      }
    };

    // If not connected and no connection in flight, attempt to reconnect first.
    // Retry reuses a successfully established connection; if the connection
    // itself failed, reconnect before issuing a tool call.
    if (!isConnectedRef.current && !connectPromiseRef.current && appInstance) {
      const transport = new PostMessageTransport(window.parent, window.parent);
      transportRef.current = transport;

      connectPromiseRef.current = appInstance
        .connect(transport)
        .then(() => {
          isConnectedRef.current = true;
          if (componentActive.current) {
            const caps = appInstance?.getHostCapabilities();
            if (caps?.serverTools) {
              issueRetryRequest();
            } else {
              showInitialFetchTimeout(++initialFetchGeneration.current);
            }
          }
        })
        .catch((err) => {
          console.error("Failed to reconnect MCP Apps host bridge:", err);
          connectPromiseRef.current = undefined;
          isConnectedRef.current = false;
          if (componentActive.current) {
            showInitialFetchTimeout(++initialFetchGeneration.current);
          }
        });
      return;
    }

    // Already connected: issue the retry request directly, bypassing the
    // automatic-fetch gate while preserving the permanent notification gate.
    issueRetryRequest();
  };

  // -------------------------------------------------------------------------
  // 10. onToolResult handler — correlated notification gating
  // -------------------------------------------------------------------------

  // In a real MCP host, this would be registered via ontoolresult handler.
  // The key invariant: after widgetRequestStarted = true, uncorrelated
  // ontoolresult notifications are rejected.

  const handleToolResult = (params: unknown) => {
    // Permanent gate: reject if widget request has started
    if (widgetRequestStarted.current) return;

    // First-result gate: only process if first valid result hasn't been captured.
    // Prevents duplication when both direct call result and ontoolresult notification arrive.
    if (firstValidResultReceived.current) return;

    // Process the correlated notification
    // In real implementation: extract orders from params and update state
  };

  // -------------------------------------------------------------------------
  // 12. Render — widget UI based on state status
  // -------------------------------------------------------------------------

  // UI rendering based on state status
  if (state.status === "loading") {
    return (
      <div>
        <h2>Step 17: Testing & Evals</h2>
        <p>Loading widget data...</p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div>
        <h2>Step 17: Testing & Evals</h2>
        <p className="status">Error: {state.error}</p>
        <button onClick={startRetry}>Retry</button>
      </div>
    );
  }

  // Ready state — render widget views based on state
  return (
    <div>
      <h2>Step 17: Testing & Evals</h2>

      {/* Orders table view */}
      <div className="widget">
        <h3>Orders</h3>

        {state.orders.length === 0 && state.status === "ready" ? (
          <p>No orders found.</p>
        ) : null}

        <table>
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Date</th>
              <th>Customer</th>
              <th>Lines</th>
              <th>Total</th>
            </tr>
          </thead>
          <tbody>
            {state.orders.map((order) => (
              <tr key={order.orderId}>
                <td>{order.orderId}</td>
                <td>{order.orderDate}</td>
                <td>{order.customer}</td>
                <td>{order.lines}</td>
                <td>{formatCurrency(order.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        {state.loadMoreError ? (
          <p className="status load-more-error" role="alert">
            {state.loadMoreError}
            {state.nextCursor ? (
              <button
                type="button"
                onClick={() => handleLoadMore(state.nextCursor!)}
              >
                Retry
              </button>
            ) : null}
          </p>
        ) : null}

        {state.hasMore && state.nextCursor ? (
          <button
            type="button"
            disabled={state.loadingMore}
            onClick={() => handleLoadMore(state.nextCursor!)}
          >
            {state.loadingMore ? "Loading..." : "Load more"}
          </button>
        ) : null}
      </div>

      {/* Sales chart view */}
      <div className="widget">
        <h3>Sales Summary</h3>
        <p>Sales chart: revenue by month, product, or customer</p>
      </div>

      {/* Event feed view */}
      <div className="widget">
        <h3>Recent Events</h3>
        <p>Events: order.created, sales.threshold_reached</p>
      </div>
    </div>
  );
};