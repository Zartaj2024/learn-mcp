/**
 * Read the data a tool returned.
 *
 * Hosts pass the whole `CallToolResult` to `ontoolresult`. Object-shaped
 * results arrive in `structuredContent`; a host that drops it still leaves the
 * text content, so this falls back to parsing that text. Returning null lets a
 * widget show its own empty state instead of crashing on unexpected shapes.
 */

export interface ToolResultLike {
  structuredContent?: unknown;
  content?: Array<{ type?: string; text?: string }>;
  isError?: boolean;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readStructured<T>(result: ToolResultLike): T | null {
  if (isRecord(result.structuredContent)) {
    return result.structuredContent as T;
  }

  const text = result.content?.find((block) => block.type === "text")?.text;
  if (!text) return null;

  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

export function readText(result: ToolResultLike): string | null {
  return result.content?.find((block) => block.type === "text")?.text ?? null;
}
