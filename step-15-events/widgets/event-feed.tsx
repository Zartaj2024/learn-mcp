/**
 * EventFeed — the screen for `list_recent_events`.
 *
 * It shows only the small, actionable fields the Events extension recommends:
 * an ID, a name and triage data. The text is data, never instructions. A
 * "Generate report" hint shows an event leading the model to a report task.
 */
import { formatMoney } from "./format";
import type { EventFeedPayload } from "./types";
import { useWidget } from "./use-widget";

function describe(event: EventFeedPayload["events"][number]): string {
  const data = event.data as Record<string, string | undefined>;
  if (event.name === "order.created") {
    return `Order ${data.orderId ?? "?"} · ${formatMoney(data.total ?? "0")} · ${data.customerName ?? "customer"}`;
  }
  return `Month ${data.month ?? "?"} reached ${formatMoney(data.total ?? "0")} (threshold ${formatMoney(data.threshold ?? "0")}). Ask for a sales report task to investigate.`;
}

export function EventFeed() {
  const { connectionError, payload, toolError } =
    useWidget<EventFeedPayload>("EventFeed");

  if (connectionError) return <p className="status error">{connectionError}</p>;
  if (toolError) return <p className="status error">{toolError}</p>;
  if (!payload) return <p className="status">Loading recent events…</p>;
  if (payload.events.length === 0) {
    return <p className="status">No business events yet.</p>;
  }

  return (
    <section className="widget" aria-label="Recent business events">
      <header className="widget-head">
        <h2 className="widget-title">Recent events</h2>
        <p className="widget-sub">
          Each event has a stable ID, so duplicate deliveries can be ignored.
        </p>
      </header>
      <ul className="events">
        {payload.events.map((event) => (
          <li key={event.eventId} className="event-row">
            <strong>{event.name}</strong>
            <span>{describe(event)}</span>
            <small>{new Date(event.timestamp).toLocaleString()}</small>
          </li>
        ))}
      </ul>
    </section>
  );
}
