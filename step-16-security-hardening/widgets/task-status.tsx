/**
 * TaskStatus — the screen for `generate_sales_report` and `get_report_task`.
 *
 * It shows the real Workflow stage while the task works, asks the model to
 * confirm when the task is `input_required`, and displays the saved report once
 * the task completes. Progress comes from the task's status message, never from
 * a timer in the iframe.
 */
import { formatCount, formatMoney } from "./format";
import type { TaskStatusPayload } from "./types";
import { useWidget } from "./use-widget";

const STAGES = [
  "queued",
  "read-monthly-totals",
  "read-top-products",
  "read-top-customers",
  "read-orders-in-pages",
  "save-report",
  "wait-for-approval",
  "published",
] as const;

function stageIndex(message: string | null): number {
  if (!message) return 0;
  const found = STAGES.indexOf(message as (typeof STAGES)[number]);
  return found < 0 ? 0 : found;
}

export function TaskStatus() {
  const { connectionError, payload, toolError } =
    useWidget<TaskStatusPayload>("TaskStatus");

  if (connectionError) {
    return <p className="status error">{connectionError}</p>;
  }
  if (toolError) {
    return <p className="status error">{toolError}</p>;
  }
  if (!payload) {
    return <p className="status">Loading the report task…</p>;
  }

  const { status, statusMessage, summary } = payload;
  const progress =
    status === "completed"
      ? 100
      : status === "failed" || status === "cancelled"
        ? 100
        : Math.round((stageIndex(statusMessage) / (STAGES.length - 1)) * 100);

  return (
    <section className="widget" aria-label="Sales report task status">
      <header className="widget-head">
        <h2 className="widget-title">Sales report task</h2>
        <p className="widget-sub">
          {payload.year ?? "—"} · <code>{payload.taskId}</code>
        </p>
      </header>

      <p className={`status ${status === "failed" ? "error" : ""}`}>
        <strong>{status.replace("_", " ")}</strong>
        {statusMessage ? ` — ${statusMessage}` : ""}
      </p>

      {status !== "completed" && status !== "failed" && status !== "cancelled" && (
        <div
          className="bar-track"
          role="progressbar"
          aria-valuenow={progress}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <span className="bar-fill" style={{ width: `${progress}%` }} />
        </div>
      )}

      {status === "input_required" && (
        <p className="status">
          Ask me to confirm publication to continue this task.
        </p>
      )}
      {payload.cancelReason && <p className="status error">{payload.cancelReason}</p>}
      {payload.error && <p className="status error">{payload.error}</p>}

      {status === "completed" && summary && (
        <>
          <dl className="totals">
            <div>
              <dt>Revenue</dt>
              <dd>{formatMoney(summary.totals.revenue)}</dd>
            </div>
            <div>
              <dt>Orders</dt>
              <dd>{formatCount(summary.totals.orders)}</dd>
            </div>
            <div>
              <dt>Customers</dt>
              <dd>{formatCount(summary.totals.customers)}</dd>
            </div>
          </dl>
          {summary.topProducts.length > 0 && (
            <p className="widget-sub">
              Top product: {summary.topProducts[0]?.name} (
              {formatMoney(summary.topProducts[0]?.revenue ?? "0")}).
            </p>
          )}
        </>
      )}
    </section>
  );
}
