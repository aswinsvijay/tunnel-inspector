import * as http from "http";
import * as net from "net";
import * as zlib from "zlib";
import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { CapturedExchange, TunnelConfig, TunnelState } from "./types";

const MAX_BODY_CAPTURE_BYTES = 512 * 1024; // 512 KB per body for UI display
const MAX_LOGS_PER_TUNNEL = 300;

interface ActiveTunnel {
  state: TunnelState;
  server?: http.Server;
}

export class ProxyManager extends EventEmitter {
  private tunnels = new Map<string, ActiveTunnel>();
  private logs = new Map<string, CapturedExchange[]>();

  public loadConfigs(configs: TunnelConfig[]): void {
    for (const cfg of configs) {
      this.tunnels.set(cfg.id, {
        state: { ...cfg, status: "stopped" },
      });
      this.logs.set(cfg.id, []);
      this.startTunnel(cfg.id);
    }
  }

  public getConfigs(): TunnelConfig[] {
    return Array.from(this.tunnels.values()).map(({ state }) => ({
      id: state.id,
      label: state.label,
      inspectorPort: state.inspectorPort,
      targetHost: state.targetHost,
      targetPort: state.targetPort,
    }));
  }

  public getTunnelStates(): TunnelState[] {
    return Array.from(this.tunnels.values()).map((t) => ({ ...t.state }));
  }

  public getLogsSnapshot(): Record<string, CapturedExchange[]> {
    const out: Record<string, CapturedExchange[]> = {};
    for (const [id, entries] of this.logs.entries()) {
      out[id] = [...entries];
    }
    return out;
  }

  public addTunnel(input: Omit<TunnelConfig, "id">): TunnelState {
    const id = randomUUID();
    const state: TunnelState = {
      id,
      ...input,
      status: "stopped",
    };
    this.tunnels.set(id, { state });
    this.logs.set(id, []);
    this.startTunnel(id);
    return state;
  }

  public removeTunnel(tunnelId: string): void {
    this.stopTunnel(tunnelId);
    this.tunnels.delete(tunnelId);
    this.logs.delete(tunnelId);
    this.emit("tunnelsUpdated", this.getTunnelStates());
  }

  public toggleTunnel(tunnelId: string): void {
    const tunnel = this.tunnels.get(tunnelId);
    if (!tunnel) {
      return;
    }
    if (tunnel.state.status === "running") {
      this.stopTunnel(tunnelId);
    } else {
      this.startTunnel(tunnelId);
    }
  }

  public clearLogs(tunnelId: string): void {
    if (this.logs.has(tunnelId)) {
      this.logs.set(tunnelId, []);
      this.emit("logsCleared", tunnelId);
    }
  }

  public disposeAll(): void {
    for (const id of this.tunnels.keys()) {
      const tunnel = this.tunnels.get(id);
      if (tunnel?.server) {
        tunnel.server.close();
        tunnel.server = undefined;
      }
    }
  }

  public startTunnel(tunnelId: string): void {
    const tunnel = this.tunnels.get(tunnelId);
    if (!tunnel || tunnel.server) {
      return;
    }

    const { inspectorPort, targetHost, targetPort } = tunnel.state;

    const server = http.createServer((clientReq, clientRes) => {
      this.handleHttpRequest(
        tunnelId,
        targetHost,
        targetPort,
        clientReq,
        clientRes,
      );
    });

    // Forward WebSocket / Upgrade requests transparently and log the handshake
    server.on("upgrade", (req, clientSocket, head) => {
      const exchange: CapturedExchange = {
        id: randomUUID(),
        tunnelId,
        timestamp: Date.now(),
        method: `WS ${req.method || "GET"}`,
        url: req.url || "/",
        statusCode: 101,
        statusMessage: "Switching Protocols",
        durationMs: 0,
        requestHeaders: { ...req.headers },
        requestBody: "[WebSocket Upgrade Stream]",
        requestSize: head.length,
      };
      this.recordExchange(tunnelId, exchange);

      const targetSocket = net.connect(targetPort, targetHost, () => {
        const reqLines = [
          `${req.method} ${req.url} HTTP/${req.httpVersion}`,
          ...Object.entries(req.headers).flatMap(([k, v]) =>
            Array.isArray(v) ? v.map((val) => `${k}: ${val}`) : `${k}: ${v}`,
          ),
          "",
          "",
        ].join("\r\n");

        targetSocket.write(reqLines);
        if (head.length > 0) {
          targetSocket.write(head);
        }
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });

      targetSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => targetSocket.destroy());
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      tunnel.state.status = "error";
      tunnel.state.error =
        err.code === "EADDRINUSE"
          ? `Port ${inspectorPort} is already in use`
          : err.message;
      tunnel.server = undefined;
      this.emit("tunnelsUpdated", this.getTunnelStates());
    });

    server.listen(inspectorPort, "127.0.0.1", () => {
      tunnel.state.status = "running";
      tunnel.state.error = undefined;
      this.emit("tunnelsUpdated", this.getTunnelStates());
    });

    tunnel.server = server;
  }

  public stopTunnel(tunnelId: string): void {
    const tunnel = this.tunnels.get(tunnelId);
    if (!tunnel) {
      return;
    }
    if (tunnel.server) {
      tunnel.server.close();
      tunnel.server = undefined;
    }
    tunnel.state.status = "stopped";
    tunnel.state.error = undefined;
    this.emit("tunnelsUpdated", this.getTunnelStates());
  }

  private handleHttpRequest(
    tunnelId: string,
    targetHost: string,
    targetPort: number,
    clientReq: http.IncomingMessage,
    clientRes: http.ServerResponse,
  ): void {
    const startTime = Date.now();
    const exchangeId = randomUUID();

    const reqChunks: Buffer[] = [];
    let reqCapturedBytes = 0;
    let reqTotalBytes = 0;

    const exchange: CapturedExchange = {
      id: exchangeId,
      tunnelId,
      timestamp: startTime,
      method: clientReq.method || "GET",
      url: clientReq.url || "/",
      requestHeaders: { ...clientReq.headers },
      requestBody: "",
      requestSize: 0,
    };

    this.recordExchange(tunnelId, exchange);

    // Rewrite Host header so local dev servers (Vite, Next, Webpack, etc.) accept the proxied request
    const outgoingHeaders: http.OutgoingHttpHeaders = { ...clientReq.headers };
    outgoingHeaders.host = `${targetHost}:${targetPort}`;

    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: clientReq.url,
        method: clientReq.method,
        headers: outgoingHeaders,
      },
      (proxyRes) => {
        exchange.statusCode = proxyRes.statusCode;
        exchange.statusMessage = proxyRes.statusMessage;
        exchange.responseHeaders = { ...proxyRes.headers };

        clientRes.writeHead(
          proxyRes.statusCode || 502,
          proxyRes.statusMessage,
          proxyRes.headers,
        );

        const resChunks: Buffer[] = [];
        let resCapturedBytes = 0;
        let resTotalBytes = 0;

        proxyRes.on("data", (chunk: Buffer) => {
          resTotalBytes += chunk.length;
          if (resCapturedBytes < MAX_BODY_CAPTURE_BYTES) {
            const slice = chunk.subarray(
              0,
              MAX_BODY_CAPTURE_BYTES - resCapturedBytes,
            );
            resChunks.push(slice);
            resCapturedBytes += slice.length;
          }
          clientRes.write(chunk);
        });

        proxyRes.on("end", () => {
          clientRes.end();
          exchange.durationMs = Date.now() - startTime;
          exchange.responseSize = resTotalBytes;
          exchange.responseBody = this.decodeBody(
            Buffer.concat(resChunks),
            proxyRes.headers["content-encoding"],
            proxyRes.headers["content-type"],
            resTotalBytes > MAX_BODY_CAPTURE_BYTES,
          );
          this.emit("exchangeUpdated", { ...exchange });
        });

        proxyRes.on("error", (err) => {
          exchange.durationMs = Date.now() - startTime;
          exchange.error = err.message;
          clientRes.destroy(err);
          this.emit("exchangeUpdated", { ...exchange });
        });
      },
    );

    proxyReq.on("error", (err) => {
      exchange.durationMs = Date.now() - startTime;
      exchange.statusCode = 502;
      exchange.statusMessage = "Bad Gateway";
      exchange.error = err.message;
      exchange.responseBody = `Proxy Error: ${err.message}`;

      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { "Content-Type": "text/plain" });
      }
      clientRes.end(`Tunnel Inspector Proxy Error: ${err.message}`);
      this.emit("exchangeUpdated", { ...exchange });
    });

    clientReq.on("data", (chunk: Buffer) => {
      reqTotalBytes += chunk.length;
      if (reqCapturedBytes < MAX_BODY_CAPTURE_BYTES) {
        const slice = chunk.subarray(
          0,
          MAX_BODY_CAPTURE_BYTES - reqCapturedBytes,
        );
        reqChunks.push(slice);
        reqCapturedBytes += slice.length;
      }
      proxyReq.write(chunk);
    });

    clientReq.on("end", () => {
      exchange.requestSize = reqTotalBytes;
      exchange.requestBody = this.decodeBody(
        Buffer.concat(reqChunks),
        clientReq.headers["content-encoding"],
        clientReq.headers["content-type"],
        reqTotalBytes > MAX_BODY_CAPTURE_BYTES,
      );
      proxyReq.end();
      this.emit("exchangeUpdated", { ...exchange });
    });

    clientReq.on("error", (err) => {
      proxyReq.destroy(err);
    });
  }

  private recordExchange(tunnelId: string, exchange: CapturedExchange): void {
    const list = this.logs.get(tunnelId) ?? [];
    list.unshift(exchange); // Newest first
    if (list.length > MAX_LOGS_PER_TUNNEL) {
      list.pop();
    }
    this.logs.set(tunnelId, list);
    this.emit("exchangeAdded", { ...exchange });
  }

  private decodeBody(
    raw: Buffer,
    contentEncoding?: string | string[],
    contentType?: string | string[],
    truncated = false,
  ): string {
    if (raw.length === 0) {
      return "";
    }

    let buf = raw;
    const enc = Array.isArray(contentEncoding)
      ? contentEncoding[0]
      : contentEncoding;

    try {
      if (enc === "gzip") {
        buf = zlib.gunzipSync(raw);
      } else if (enc === "deflate") {
        buf = zlib.inflateSync(raw);
      } else if (enc === "br") {
        buf = zlib.brotliDecompressSync(raw);
      }
    } catch {
      // Fallback if truncated compressed stream fails to decompress
      return `[Compressed (${enc}) body: ${raw.length} bytes — unable to decompress]`;
    }

    const ct =
      (Array.isArray(contentType) ? contentType[0] : contentType) || "";
    const isBinaryType =
      ct.startsWith("image/") ||
      ct.startsWith("audio/") ||
      ct.startsWith("video/") ||
      ct.includes("octet-stream") ||
      ct.includes("protobuf");

    // Quick null-byte check for binary payloads without explicit binary Content-Type
    if (isBinaryType || buf.subarray(0, 512).includes(0)) {
      return `[Binary payload: ${buf.length} bytes${ct ? ` (${ct})` : ""}]`;
    }

    const text = buf.toString("utf8");
    return truncated
      ? `${text}\n\n... [Truncated at ${MAX_BODY_CAPTURE_BYTES} bytes]`
      : text;
  }
}
