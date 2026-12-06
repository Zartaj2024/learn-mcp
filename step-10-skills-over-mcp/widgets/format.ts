/**
 * Small display helpers shared by the widgets.
 *
 * Postgres returns `numeric` as a string so no precision is lost on the wire.
 * The widgets only format those strings for people; they never do arithmetic
 * that a database result depends on.
 */

const money = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const whole = new Intl.NumberFormat(undefined, {
  maximumFractionDigits: 0,
});

export function formatMoney(value: string | number | undefined): string {
  if (value === undefined) return "—";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? money.format(parsed) : String(value);
}

export function formatCount(value: number | undefined): string {
  return value === undefined ? "—" : whole.format(value);
}

export function formatDate(value: string | undefined): string {
  if (!value) return "—";
  // The server sends YYYY-MM-DD. Formatting it through Date would shift the
  // day for people west of UTC, so show the parts it already sent.
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const [, year, month, day] = match;
  return `${day}/${month}/${year}`;
}

export function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
