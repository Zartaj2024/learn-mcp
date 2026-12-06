/**
 * OrdersTable — the screen for `list_orders`.
 *
 * The tool result holds one page of orders and a cursor. "Load more" calls the
 * same tenant-scoped tool again through the host; the widget never sees a
 * database, a token or another company's rows.
 */
import { useEffect, useState } from "react";
import { formatCount, formatDate, formatMoney } from "./format";
import { readStructured, readText, type ToolResultLike } from "./read";
import type { OrderRow, OrdersPayload } from "./types";
import { useWidget } from "./use-widget";

export function OrdersTable() {
  const { app, connectionError, payload, toolError } =
    useWidget<OrdersPayload>("OrdersTable");
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  useEffect(() => {
    if (!payload) return;
    setRows(payload.orders);
    setCursor(payload.nextCursor);
    setHasMore(payload.hasMore);
    setPageError(null);
  }, [payload]);

  async function loadMore() {
    if (!app || !cursor) return;
    setLoading(true);
    setPageError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor },
      });
      const shaped = result as ToolResultLike;
      if (shaped.isError) {
        setPageError(readText(shaped) ?? "Could not load the next page.");
        return;
      }
      const next = readStructured<OrdersPayload>(shaped);
      if (next === null) {
        setPageError("Could not read the next page.");
        return;
      }
      setRows((current) => [...current, ...next.orders]);
      setCursor(next.nextCursor);
      setHasMore(next.hasMore);
    } catch (error) {
      setPageError(
        error instanceof Error ? error.message : "Could not load the next page.",
      );
    } finally {
      setLoading(false);
    }
  }

  if (connectionError) {
    return <p className="status error">{connectionError}</p>;
  }
  if (toolError) {
    return <p className="status error">{toolError}</p>;
  }
  if (!payload) {
    return <p className="status">Loading orders…</p>;
  }

  const first = rows[0];
  const last = rows.at(-1);

  return (
    <section className="widget" aria-label="Orders">
      <header className="widget-head">
        <h2 className="widget-title">Orders</h2>
        <p className="widget-sub">
          {first && last
            ? `${formatCount(rows.length)} order(s), ${formatDate(first.orderDate)} back to ${formatDate(last.orderDate)}`
            : "No orders matched those filters."}
        </p>
      </header>

      {rows.length === 0 ? (
        <p className="empty">No orders matched those filters.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Lines
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((order) => (
                <tr key={order.orderId}>
                  <td className="order-id">{order.orderId}</td>
                  <td>{formatDate(order.orderDate)}</td>
                  <td>{order.customer}</td>
                  <td className="num">{formatCount(Number(order.lines))}</td>
                  <td className="num">{formatMoney(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="table-foot">
        <span>
          {hasMore ? "More pages are available." : "End of the matching orders."}
        </span>
        {hasMore && (
          <button type="button" onClick={loadMore} disabled={loading}>
            {loading ? "Loading…" : "Load more"}
          </button>
        )}
      </div>

      {pageError && <p className="status error">{pageError}</p>}
    </section>
  );
}
