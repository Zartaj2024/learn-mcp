/**
 * The shapes the tools return to their widgets.
 *
 * These mirror the output schemas in `src/orders.ts`. They are kept in the
 * widget folder because the widget bundle runs in the chat's sandbox, not in
 * the Worker, and should not import server code (or anything Node-only).
 */

export interface OrderRow {
  orderId: string;
  orderDate: string;
  customer: string;
  lines: number;
  total: string | number;
}

export interface OrdersPayload {
  orders: OrderRow[];
  nextCursor: string | null;
  hasMore: boolean;
}

export type SummaryBy = "month" | "product" | "customer";

export interface SummaryRow {
  bucket: string;
  revenue?: string | number;
  orders?: number;
  units?: number;
}

export interface SummaryPayload {
  by: SummaryBy;
  rows: SummaryRow[];
  rowCount: number;
  totals: { revenue: string; orders: number };
}

export interface CustomerOption {
  customerId: string;
  name: string;
}

export interface ProductOption {
  productId: string;
  name: string;
  catalogPrice: string | number;
}

export interface OrderFormPayload {
  customers: CustomerOption[];
  products: ProductOption[];
  /** YYYY-MM-DD, supplied by the server so the form starts on the right day. */
  today: string;
}

export interface OrderLineInput {
  productId: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId: string;
  orderDate: string;
  items: OrderLineInput[];
}

export interface CreatedOrderPayload {
  orderId: string;
  orderDate: string;
  customerId: string;
  lines: Array<{ productId: string; quantity: number; unitPrice: string }>;
  total: string;
}
