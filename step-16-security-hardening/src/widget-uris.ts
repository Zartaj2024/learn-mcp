/**
 * The stable `ui://` URIs a tool points at.
 *
 * Tools and resources are registered separately: a tool's `_meta.ui.resourceUri`
 * names one of these, and the matching resource serves the built HTML. Keeping
 * the strings in one place stops a typo from silently producing a text-only
 * result in a widget-capable host.
 */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
  eventFeed: "ui://stockroom/event-feed.html",
} as const;
