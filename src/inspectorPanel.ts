import * as vscode from "vscode";
import * as fs from "fs";
import { randomBytes } from "crypto";
import { ProxyManager } from "./proxyManager";
import {
  CapturedExchange,
  ExtensionToWebviewMessage,
  TunnelState,
  WebviewToExtensionMessage,
} from "./types";

const STORAGE_KEY = "tunnelInspector.configs";

export class InspectorPanel {
  public static currentPanel: InspectorPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  public static createOrShow(
    context: vscode.ExtensionContext,
    proxyManager: ProxyManager,
  ): void {
    const column =
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

    if (InspectorPanel.currentPanel) {
      InspectorPanel.currentPanel.panel.reveal(column);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "tunnelInspector",
      "Tunnel Inspector",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(context.extensionUri, "dist", "webview"),
        ],
      },
    );

    InspectorPanel.currentPanel = new InspectorPanel(
      panel,
      context,
      proxyManager,
    );
  }

  private constructor(
    panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly proxyManager: ProxyManager,
  ) {
    this.panel = panel;
    this.panel.webview.html = this.getHtmlForWebview(this.panel.webview);

    const onTunnelsUpdated = (tunnels: TunnelState[]) => {
      this.postMessage({ type: "tunnelsUpdated", tunnels });
    };
    const onExchangeAdded = (exchange: CapturedExchange) => {
      this.postMessage({ type: "exchangeAdded", exchange });
    };
    const onExchangeUpdated = (exchange: CapturedExchange) => {
      this.postMessage({ type: "exchangeUpdated", exchange });
    };
    const onLogsCleared = (tunnelId: string) => {
      this.postMessage({ type: "logsCleared", tunnelId });
    };

    this.proxyManager.on("tunnelsUpdated", onTunnelsUpdated);
    this.proxyManager.on("exchangeAdded", onExchangeAdded);
    this.proxyManager.on("exchangeUpdated", onExchangeUpdated);
    this.proxyManager.on("logsCleared", onLogsCleared);

    this.disposables.push({
      dispose: () => {
        this.proxyManager.off("tunnelsUpdated", onTunnelsUpdated);
        this.proxyManager.off("exchangeAdded", onExchangeAdded);
        this.proxyManager.off("exchangeUpdated", onExchangeUpdated);
        this.proxyManager.off("logsCleared", onLogsCleared);
      },
    });

    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewToExtensionMessage) => this.handleMessage(msg),
      null,
      this.disposables,
    );

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
  }

  private getHtmlForWebview(webview: vscode.Webview): string {
    const webviewDist = vscode.Uri.joinPath(
      this.context.extensionUri,
      "dist",
      "webview",
    );
    const htmlPath = vscode.Uri.joinPath(webviewDist, "index.html");
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(webviewDist, "styles.css"),
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(webviewDist, "main.js"),
    );
    const nonce = randomBytes(16).toString("hex");

    const rawHtml = fs.readFileSync(htmlPath.fsPath, "utf8");
    return rawHtml
      .replaceAll("{{cspSource}}", webview.cspSource)
      .replaceAll("{{nonce}}", nonce)
      .replaceAll("{{styleUri}}", styleUri.toString())
      .replaceAll("{{scriptUri}}", scriptUri.toString());
  }

  private async handleMessage(msg: WebviewToExtensionMessage): Promise<void> {
    switch (msg.type) {
      case "ready": {
        this.postMessage({
          type: "init",
          tunnels: this.proxyManager.getTunnelStates(),
          logsByTunnel: this.proxyManager.getLogsSnapshot(),
        });
        break;
      }
      case "addTunnel": {
        const { label, inspectorPort, targetHost, targetPort } = msg.payload;
        if (
          inspectorPort === targetPort &&
          (targetHost === "127.0.0.1" || targetHost === "localhost")
        ) {
          vscode.window.showErrorMessage(
            "Inspector port and Target port cannot be identical on localhost.",
          );
          return;
        }
        this.proxyManager.addTunnel({
          label: label.trim() || `:${inspectorPort} → :${targetPort}`,
          inspectorPort,
          targetHost: targetHost.trim() || "127.0.0.1",
          targetPort,
        });
        await this.persistConfigs();
        break;
      }
      case "removeTunnel": {
        this.proxyManager.removeTunnel(msg.tunnelId);
        await this.persistConfigs();
        break;
      }
      case "toggleTunnel": {
        this.proxyManager.toggleTunnel(msg.tunnelId);
        break;
      }
      case "clearLogs": {
        this.proxyManager.clearLogs(msg.tunnelId);
        break;
      }
    }
  }

  private async persistConfigs(): Promise<void> {
    await this.context.workspaceState.update(
      STORAGE_KEY,
      this.proxyManager.getConfigs(),
    );
  }

  private postMessage(message: ExtensionToWebviewMessage): void {
    this.panel.webview.postMessage(message);
  }

  public dispose(): void {
    InspectorPanel.currentPanel = undefined;
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
  }
}
