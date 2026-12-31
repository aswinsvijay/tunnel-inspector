import * as vscode from "vscode";
import { InspectorPanel } from "./inspectorPanel";
import { ProxyManager } from "./proxyManager";
import { TunnelConfig } from "./types";

const STORAGE_KEY = "tunnelInspector.configs";
let proxyManager: ProxyManager;

export function activate(context: vscode.ExtensionContext): void {
  proxyManager = new ProxyManager();

  const savedConfigs = context.workspaceState.get<TunnelConfig[]>(
    STORAGE_KEY,
    [],
  );
  if (savedConfigs.length > 0) {
    proxyManager.loadConfigs(savedConfigs);
  }

  const openCommand = vscode.commands.registerCommand(
    "tunnel-inspector.open",
    () => {
      InspectorPanel.createOrShow(context, proxyManager);
    },
  );

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBarItem.command = "tunnelInspector.open";
  const updateStatusBar = () => {
    const running = proxyManager
      .getTunnelStates()
      .filter((t) => t.status === "running").length;
    statusBarItem.text = `$(radio-tower) Tunnels: ${running}`;
    statusBarItem.tooltip = "Open Tunnel Inspector";
  };
  updateStatusBar();
  statusBarItem.show();

  proxyManager.on("tunnelsUpdated", updateStatusBar);

  context.subscriptions.push(openCommand, statusBarItem, {
    dispose: () => proxyManager.disposeAll(),
  });
}

export function deactivate(): void {
  proxyManager?.disposeAll();
}
