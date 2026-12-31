export const WIDGET_CSS = `
  body {
    font-family: system-ui, sans-serif;
    padding: 20px;
    background: #f8f9fa;
  }
  .status {
    color: #666;
    margin-top: 10px;
  }
  .widget {
    max-width: 700px;
  }
  .widget h2 {
    font-size: 16px;
    margin: 0 0 10px;
  }
  table {
    border-collapse: collapse;
    width: 100%;
    margin-top: 10px;
  }
  th,
  td {
    border: 1px solid #ddd;
    padding: 8px;
    text-align: left;
    font-size: 13px;
  }
  th {
    background: #f2f2f2;
    font-weight: 600;
  }
  tr:nth-child(even) td {
    background: #fafafa;
  }
  button {
    margin-top: 10px;
    padding: 8px 16px;
    cursor: pointer;
    font-size: 13px;
    border: 1px solid #ccc;
    background: #fff;
    border-radius: 4px;
  }
  button:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  button:hover:not(:disabled) {
    background: #f0f0f0;
  }
  .totals {
    margin: 12px 0;
    font-weight: 600;
    font-size: 13px;
  }
  .totals span + span {
    margin-left: 16px;
  }
  svg {
    display: block;
    margin-top: 10px;
    overflow: visible;
  }
  ul {
    list-style: none;
    padding: 0;
    margin: 10px 0 0;
  }
  li {
    margin-bottom: 12px;
    padding: 10px;
    border: 1px solid #ddd;
    border-radius: 4px;
    background: #fff;
    font-size: 13px;
  }
  li strong {
    color: #111827;
  }
  pre {
    margin: 4px 0 0;
    font-size: 11px;
    line-height: 1.4;
    overflow: auto;
    max-height: 200px;
    color: #4b5563;
  }
  .empty,
  .error {
    font-style: italic;
  }
  .empty {
    color: #6b7280;
  }
  .error {
    color: #b00020;
  }
`;
