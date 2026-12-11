/**
 * SalesChart — the screen for `get_sales_summary`.
 *
 * It draws the summary with plain CSS bars instead of pulling a chart library
 * into the iframe. That keeps the bundle small and avoids a CSP entry for a
 * CDN. Each bar is a text label plus a width, so the same data is readable in
 * high-contrast and narrow layouts.
 */
import { formatCount, formatMoney, titleCase } from "./format";
import type { SummaryPayload, SummaryRow } from "./types";
import { useWidget } from "./use-widget";

const TITLES: Record<SummaryPayload["by"], string> = {
  month: "Sales by month",
  product: "Sales by product",
  customer: "Sales by customer",
};

function revenueOf(row: SummaryRow): number {
  const value = Number(row.revenue ?? 0);
  return Number.isFinite(value) ? value : 0;
}

export function SalesChart() {
  const { connectionError, payload, toolError } =
    useWidget<SummaryPayload>("SalesChart");

  if (connectionError) {
    return <p className="status error">{connectionError}</p>;
  }
  if (toolError) {
    return <p className="status error">{toolError}</p>;
  }
  if (!payload) {
    return <p className="status">Loading the sales summary…</p>;
  }

  const max = Math.max(...payload.rows.map(revenueOf), 0);

  return (
    <section className="widget" aria-label={TITLES[payload.by] ?? "Sales summary"}>
      <header className="widget-head">
        <h2 className="widget-title">{TITLES[payload.by] ?? "Sales summary"}</h2>
        <p className="widget-sub">
          {formatCount(payload.rowCount)} row(s). Bars compare revenue in the
          same company.
        </p>
      </header>

      <dl className="totals">
        <div>
          <dt>Total revenue</dt>
          <dd>{formatMoney(payload.totals.revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(payload.totals.orders)}</dd>
        </div>
      </dl>

      {payload.rows.length === 0 ? (
        <p className="empty">No sales matched those filters.</p>
      ) : (
        <div className="bars" role="list">
          {payload.rows.map((row) => {
            const revenue = revenueOf(row);
            const width = max === 0 ? 0 : Math.max((revenue / max) * 100, 2);
            return (
              <div className="bar-row" role="listitem" key={row.bucket}>
                <span className="bar-label" title={row.bucket}>
                  {row.bucket}
                </span>
                <span
                  className="bar-track"
                  role="img"
                  aria-label={`${row.bucket}: ${formatMoney(row.revenue)}`}
                >
                  <span className="bar-fill" style={{ width: `${width}%` }} />
                </span>
                <span className="bar-value">
                  {formatMoney(row.revenue)}
                  {row.units !== undefined ? ` · ${formatCount(row.units)} units` : ""}
                  {row.orders !== undefined && payload.by !== "month"
                    ? ` · ${formatCount(row.orders)} orders`
                    : ""}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <p className="hint" style={{ marginTop: 10 }}>
        Grouped by {titleCase(payload.by)}.
      </p>
    </section>
  );
}
