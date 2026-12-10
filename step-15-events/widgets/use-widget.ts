/**
 * One hook shared by every widget.
 *
 * It connects to the host with the standard MCP Apps `useApp` hook, applies the
 * host's theme and CSS variables, and keeps the tool result in React state.
 * Widgets stay framework-portable: nothing here talks to a Claude-only or
 * ChatGPT-only API.
 */
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import { readStructured, readText, type ToolResultLike } from "./read";

export interface WidgetState<T> {
  app: ReturnType<typeof useApp>["app"];
  connected: boolean;
  connectionError: string | null;
  payload: T | null;
  toolError: string | null;
}

export function useWidget<T>(name: string): WidgetState<T> {
  const [payload, setPayload] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      // The host sends the result after connecting. Set the handler first so
      // the first result is never missed.
      created.ontoolresult = (result) => {
        const shaped = result as ToolResultLike;
        if (shaped.isError) {
          setToolError(readText(shaped) ?? "The tool returned an error.");
          return;
        }
        const data = readStructured<T>(shaped);
        if (data === null) {
          setToolError("This screen could not read the tool result.");
          return;
        }
        setToolError(null);
        setPayload(data);
      };
    },
  });

  // Copies the host's CSS variables and color-scheme onto :root, so the widget
  // follows light/dark and the host's palette instead of shipping its own.
  useHostStyles(app, app?.getHostContext());

  return {
    app,
    connected: isConnected,
    connectionError: error?.message ?? null,
    payload,
    toolError,
  };
}
