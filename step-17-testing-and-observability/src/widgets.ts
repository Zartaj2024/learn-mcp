/**
 * Register the built widgets as MCP Apps resources.
 *
 * `registerAppResource` defaults the MIME type to the MCP Apps profile
 * (`text/html;profile=mcp-app`), which tells a host to render the HTML in the
 * interactive sandbox rather than print its source. The same resource works in
 * every host that implements the MCP Apps extension.
 *
 * One HTML file holds all three screens, so each read swaps in the view marker
 * and title. The result is still a complete, self-contained document.
 */
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import appHtml from "../widgets/generated/app.html";
import { WIDGET_URIS } from "./widget-uris";

interface WidgetResource {
  name: string;
  view: string;
  title: string;
  uri: string;
  description: string;
}

const WIDGETS: WidgetResource[] = [
  {
    name: "Orders table",
    view: "orders-table",
    title: "Orders",
    uri: WIDGET_URIS.ordersTable,
    description:
      "An interactive table of the signed-in company's orders, with a Load more button that pages through list_orders.",
  },
  {
    name: "Sales chart",
    view: "sales-chart",
    title: "Sales summary",
    uri: WIDGET_URIS.salesChart,
    description:
      "A revenue chart for the signed-in company's sales summary, grouped by month, product or customer.",
  },
  {
    name: "Order form",
    view: "order-form",
    title: "Create an order",
    uri: WIDGET_URIS.orderForm,
    description:
      "An order-entry form for the signed-in company that calls create_order through the host.",
  },
  {
    name: "Task status",
    view: "task-status",
    title: "Sales report task",
    uri: WIDGET_URIS.taskStatus,
    description:
      "Progress and result of a long-running sales report task: working, input required, completed, failed or cancelled.",
  },
  {
    name: "Event feed",
    view: "event-feed",
    title: "Recent events",
    uri: WIDGET_URIS.eventFeed,
    description:
      "Recent order.created and sales.threshold_reached events for this company, with stable IDs for deduplication.",
  },
];

function htmlFor(widget: WidgetResource): string {
  return appHtml
    .replaceAll("__STOCKROOM_VIEW_NAME__", widget.view)
    .replaceAll("__STOCKROOM_TITLE__", widget.title);
}

/** Called for every request's fresh server, like the tools. */
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      {
        description: widget.description,
        _meta: { ui: { prefersBorder: true } },
      },
      async () => ({
        contents: [
          {
            uri: widget.uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: htmlFor(widget),
            _meta: { ui: { prefersBorder: true } },
          },
        ],
      }),
    );
  }
}
