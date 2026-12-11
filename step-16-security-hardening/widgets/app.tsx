/**
 * The one script every widget resource loads.
 *
 * Three near-identical 900 KB bundles would make the Worker's text modules
 * needlessly large, so all three screens ship in one bundle and the resource
 * URI picks the view with a small marker above the script. Only the chosen
 * component mounts; the other two only add code, not DOM or network calls.
 */
import { createRoot } from "react-dom/client";
import { OrderForm } from "./order-form";
import { OrdersTable } from "./orders-table";
import { SalesChart } from "./sales-chart";
import { TaskStatus } from "./task-status";
import { EventFeed } from "./event-feed";

const VIEWS = {
  "orders-table": OrdersTable,
  "sales-chart": SalesChart,
  "order-form": OrderForm,
  "task-status": TaskStatus,
  "event-feed": EventFeed,
} as const;

type View = keyof typeof VIEWS;

declare global {
  interface Window {
    /** Written by the HTML shell the build step generates. */
    __STOCKROOM_VIEW__?: string;
  }
}

function isView(value: string | undefined): value is View {
  return value !== undefined && Object.hasOwn(VIEWS, value);
}

const requested = window.__STOCKROOM_VIEW__;
const view = isView(requested) ? requested : "orders-table";
const Component = VIEWS[view];

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(<Component />);
} else if (requested !== undefined && !isView(requested)) {
  // Should be impossible unless the server and the bundle disagree.
  document.body.textContent = `Unknown widget: ${requested}`;
}
