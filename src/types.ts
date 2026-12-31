export type TunnelStatus = "running" | "stopped" | "error";

export interface TunnelConfig {
  id: string;
  label: string;
  inspectorPort: number;
  targetHost: string;
  targetPort: number;
}

export interface TunnelState extends TunnelConfig {
  status: TunnelStatus;
  error?: string;
}

export interface CapturedExchange {
  id: string;
  tunnelId: string;
  timestamp: number;
  method: string;
  url: string;
  statusCode?: number;
  statusMessage?: string;
  durationMs?: number;
  requestHeaders: Record<string, string | string[] | undefined>;
  requestBody: string;
  requestSize: number;
  responseHeaders?: Record<string, string | string[] | undefined>;
  responseBody?: string;
  responseSize?: number;
  error?: string;
}

export type WebviewToExtensionMessage =
  | { type: "ready" }
  | {
      type: "addTunnel";
      payload: {
        label: string;
        inspectorPort: number;
        targetHost: string;
        targetPort: number;
      };
    }
  | { type: "removeTunnel"; tunnelId: string }
  | { type: "toggleTunnel"; tunnelId: string }
  | { type: "clearLogs"; tunnelId: string };

export type ExtensionToWebviewMessage =
  | {
      type: "init";
      tunnels: TunnelState[];
      logsByTunnel: Record<string, CapturedExchange[]>;
    }
  | { type: "tunnelsUpdated"; tunnels: TunnelState[] }
  | { type: "exchangeAdded"; exchange: CapturedExchange }
  | { type: "exchangeUpdated"; exchange: CapturedExchange }
  | { type: "logsCleared"; tunnelId: string };
