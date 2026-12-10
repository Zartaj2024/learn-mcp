/**
 * The shared stylesheet for every widget.
 *
 * `useHostStyles` copies the host's CSS variables onto `:root` and sets
 * `color-scheme`, so the fallbacks below only apply in hosts that send fewer
 * variables. Backgrounds stay transparent so the host's card shows through.
 * `light-dark()` keeps the same CSS working in both themes.
 */
export const WIDGET_CSS = `
  :root {
    color-scheme: light dark;
    --ink: var(--color-text-primary, light-dark(#111827, #f3f4f6));
    --sub: var(--color-text-secondary, light-dark(#4b5563, #9ca3af));
    --line: var(--color-border-default, light-dark(#e5e7eb, #374151));
    --card: var(--color-background-secondary, transparent);
    --accent: var(--color-text-info, light-dark(#1d4ed8, #93c5fd));
    --good: var(--color-text-success, light-dark(#047857, #6ee7b7));
    --bad: var(--color-text-danger, light-dark(#b91c1c, #fca5a5));
    --radius: var(--border-radius-md, 10px);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--ink);
    font: 14px/1.45 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  }
  #root { padding: 12px 4px 16px; }
  .widget { max-width: 720px; }
  .widget-head { margin: 0 0 10px; }
  .widget-title { margin: 0; font-size: 15px; font-weight: 650; letter-spacing: -0.01em; }
  .widget-sub { margin: 2px 0 0; color: var(--sub); font-size: 12.5px; }
  .muted { color: var(--sub); }
  .empty, .status {
    padding: 14px;
    border: 1px dashed var(--line);
    border-radius: var(--radius);
    color: var(--sub);
  }
  .status.error { border-color: var(--bad); color: var(--bad); }
  .status.success { border-color: var(--good); color: var(--good); }

  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--sub); background: var(--card); }
  tbody tr:last-child td { border-bottom: 0; }
  td.num, th.num { text-align: right; }
  .order-id { font-family: var(--font-mono, ui-monospace, monospace); font-size: 12.5px; }
  .table-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; font-size: 12px; color: var(--sub); }

  .totals { display: flex; flex-wrap: wrap; gap: 18px; margin: 0 0 12px; }
  .totals div { min-width: 110px; }
  .totals dt { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--sub); }
  .totals dd { margin: 2px 0 0; font-size: 18px; font-weight: 650; font-variant-numeric: tabular-nums; }
  .bars { display: grid; gap: 7px; }
  .bar-row { display: grid; grid-template-columns: minmax(70px, 28%) 1fr minmax(64px, auto); gap: 8px; align-items: center; }
  .bar-label { font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-track { height: 18px; background: var(--card); border: 1px solid var(--line); border-radius: 6px; overflow: hidden; }
  .bar-fill { height: 100%; min-width: 2px; background: var(--accent); opacity: 0.85; border-radius: 5px; }
  .bar-value { text-align: right; font-size: 12px; font-variant-numeric: tabular-nums; color: var(--sub); }

  .events { list-style: none; padding: 0; margin: 0; display: grid; gap: 8px; }
  .event-row { display: grid; gap: 2px; padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--card); }
  .event-row strong { font-size: 12px; letter-spacing: 0.02em; }
  .event-row span { font-size: 13px; }
  .event-row small { color: var(--sub); font-size: 11px; }

  form { display: grid; gap: 10px; }
  fieldset { margin: 0; padding: 10px; border: 1px solid var(--line); border-radius: var(--radius); }
  legend { padding: 0 4px; font-size: 12px; color: var(--sub); }
  .field { display: grid; gap: 4px; }
  .field > span { font-size: 12px; color: var(--sub); }
  .row { display: flex; gap: 8px; align-items: end; flex-wrap: wrap; }
  .row > .field { flex: 1 1 150px; }
  input, select, button {
    font: inherit;
    color: inherit;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 7px;
    padding: 7px 9px;
    min-height: 34px;
  }
  button { cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: light-dark(#fff, #0b1020); font-weight: 600; }
  button.ghost { background: transparent; }
  button:disabled { opacity: 0.55; cursor: default; }
  .line { display: grid; grid-template-columns: 1fr 88px 34px; gap: 8px; align-items: center; }
  .line + .line { margin-top: 8px; }
  .remove { padding: 0; line-height: 1; min-height: 32px; }
  .actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .hint { margin: 0; font-size: 12px; color: var(--sub); }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
`;
