/**
 * OrderForm — the screen for `show_order_form`.
 *
 * The form starts from the signed-in company's customers and products, then
 * calls `create_order` through the host. The server still re-checks the company,
 * the customer, the products and the prices; the form is only a convenient
 * front end for the same tool the model can call.
 */
import { useEffect, useState, type FormEvent } from "react";
import { formatMoney } from "./format";
import { readStructured, readText, type ToolResultLike } from "./read";
import type {
  CreatedOrderPayload,
  OrderFormPayload,
} from "./types";
import { useWidget } from "./use-widget";

interface Line {
  key: number;
  productId: string;
  quantity: string;
}

let nextKey = 1;

function newLine(productId = ""): Line {
  return { key: nextKey++, productId, quantity: "1" };
}

type Status = "idle" | "submitting" | "success" | "error";

export function OrderForm() {
  const { app, connectionError, payload, toolError } =
    useWidget<OrderFormPayload>("OrderForm");
  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [formError, setFormError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrderPayload | null>(null);

  useEffect(() => {
    if (!payload) return;
    setCustomerId(payload.customers[0]?.customerId ?? "");
    setOrderDate(payload.today);
    setLines([newLine(payload.products[0]?.productId ?? "")]);
    setStatus("idle");
    setFormError(null);
    setCreated(null);
  }, [payload]);

  function updateLine(key: number, patch: Partial<Line>) {
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    );
  }

  function addLine() {
    setLines((current) => [
      ...current,
      newLine(payload?.products[0]?.productId ?? ""),
    ]);
  }

  function removeLine(key: number) {
    setLines((current) =>
      current.length === 1 ? current : current.filter((line) => line.key !== key),
    );
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!app) {
      setFormError("This screen is still connecting to the server.");
      return;
    }
    const items = lines
      .filter((line) => line.productId && Number(line.quantity) > 0)
      .map((line) => ({
        productId: line.productId,
        quantity: Number(line.quantity),
      }));
    if (!customerId || !orderDate || items.length === 0) {
      setFormError("Choose a customer, a date and at least one product.");
      return;
    }

    setStatus("submitting");
    setFormError(null);
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customerId, orderDate, items },
      });
      const shaped = result as ToolResultLike;
      if (shaped.isError) {
        setFormError(readText(shaped) ?? "The order could not be created.");
        setStatus("error");
        return;
      }
      const order = readStructured<CreatedOrderPayload>(shaped);
      if (order === null) {
        setFormError("The server returned an order this screen could not read.");
        setStatus("error");
        return;
      }
      setCreated(order);
      setStatus("success");
      // Tell the conversation what the user just did. Failure to send the
      // message must not hide the fact that the order was created.
      try {
        await app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `The order form created ${order.orderId} for ${order.customerId}, total ${order.total}.`,
            },
          ],
        });
      } catch {
        // The order is already saved; the confirmation below is enough.
      }
    } catch (error) {
      setFormError(
        error instanceof Error ? error.message : "The order could not be created.",
      );
      setStatus("error");
    }
  }

  function startAnother() {
    setCreated(null);
    setStatus("idle");
    setFormError(null);
    setLines([newLine(payload?.products[0]?.productId ?? "")]);
  }

  if (connectionError) {
    return <p className="status error">{connectionError}</p>;
  }
  if (toolError) {
    return <p className="status error">{toolError}</p>;
  }
  if (!payload) {
    return <p className="status">Loading the order form…</p>;
  }

  if (created) {
    return (
      <section className="widget" aria-label="Order created">
        <header className="widget-head">
          <h2 className="widget-title">Order created</h2>
          <p className="widget-sub">
            {created.orderId} · {created.orderDate}
          </p>
        </header>
        <dl className="totals">
          <div>
            <dt>Total</dt>
            <dd>{formatMoney(created.total)}</dd>
          </div>
          <div>
            <dt>Lines</dt>
            <dd>{created.lines.length}</dd>
          </div>
        </dl>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Product</th>
                <th scope="col" className="num">
                  Quantity
                </th>
                <th scope="col" className="num">
                  Unit price
                </th>
              </tr>
            </thead>
            <tbody>
              {created.lines.map((line, index) => (
                <tr key={`${line.productId}-${index}`}>
                  <td className="order-id">{line.productId}</td>
                  <td className="num">{line.quantity}</td>
                  <td className="num">{formatMoney(line.unitPrice)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="actions" style={{ marginTop: 10 }}>
          <button type="button" className="primary" onClick={startAnother}>
            Create another order
          </button>
        </div>
      </section>
    );
  }

  const hasCustomers = payload.customers.length > 0;
  const hasProducts = payload.products.length > 0;
  const busy = status === "submitting";

  return (
    <section className="widget" aria-label="Create an order">
      <header className="widget-head">
        <h2 className="widget-title">Create an order</h2>
        <p className="widget-sub">
          Prices come from each product's current catalog price on the server.
        </p>
      </header>

      {!hasCustomers || !hasProducts ? (
        <p className="empty">
          This company has no {hasCustomers ? "products" : "customers"} yet, so
          an order cannot be built here.
        </p>
      ) : (
        <form onSubmit={submit}>
          <div className="row">
            <label className="field">
              <span>Customer</span>
              <select
                value={customerId}
                onChange={(event) => setCustomerId(event.target.value)}
                required
              >
                <option value="" disabled>
                  Choose a customer
                </option>
                {payload.customers.map((customer) => (
                  <option key={customer.customerId} value={customer.customerId}>
                    {customer.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Order date</span>
              <input
                type="date"
                value={orderDate}
                onChange={(event) => setOrderDate(event.target.value)}
                required
              />
            </label>
          </div>

          <fieldset>
            <legend>Products</legend>
            {lines.map((line) => (
              <div className="line" key={line.key}>
                <label className="field">
                  <span className="sr-only">Product</span>
                  <select
                    value={line.productId}
                    onChange={(event) =>
                      updateLine(line.key, { productId: event.target.value })
                    }
                    required
                  >
                    <option value="" disabled>
                      Choose a product
                    </option>
                    {payload.products.map((product) => (
                      <option key={product.productId} value={product.productId}>
                        {product.name} · {formatMoney(product.catalogPrice)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span className="sr-only">Quantity</span>
                  <input
                    type="number"
                    min={1}
                    max={1000}
                    step={1}
                    value={line.quantity}
                    onChange={(event) =>
                      updateLine(line.key, { quantity: event.target.value })
                    }
                    required
                  />
                </label>
                <button
                  type="button"
                  className="ghost remove"
                  onClick={() => removeLine(line.key)}
                  disabled={lines.length === 1}
                  aria-label="Remove line"
                  title="Remove line"
                >
                  ×
                </button>
              </div>
            ))}
            <button type="button" className="ghost" onClick={addLine}>
              Add another product
            </button>
          </fieldset>

          <div className="actions">
            <button type="submit" className="primary" disabled={busy}>
              {busy ? "Saving…" : "Create order"}
            </button>
            <p className="hint">
              The server re-checks the customer, products and prices.
            </p>
          </div>
        </form>
      )}

      {formError && <p className="status error">{formError}</p>}
    </section>
  );
}
