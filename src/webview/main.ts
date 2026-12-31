import type {
  CapturedExchange,
  ExtensionToWebviewMessage,
  TunnelState,
  WebviewToExtensionMessage,
} from "../types";

interface VsCodeApi {
  postMessage(message: WebviewToExtensionMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

type DetailTab = "headers" | "reqBody" | "resBody";

interface UiState {
  tunnels: TunnelState[];
  logsByTunnel: Record<string, CapturedExchange[]>;
  activeTunnelId: string | null;
  selectedExchangeId: string | null;
  detailTab: DetailTab;
  filterText: string;
}

const vscode = acquireVsCodeApi();

const state: UiState = {
  tunnels: [],
  logsByTunnel: {},
  activeTunnelId: null,
  selectedExchangeId: null,
  detailTab: "headers",
  filterText: "",
};

const form = document.getElementById("addTunnelForm") as HTMLFormElement;
const labelInput = document.getElementById("labelInput") as HTMLInputElement;
const inspectorPortInput = document.getElementById(
  "inspectorPortInput",
) as HTMLInputElement;
const targetHostInput = document.getElementById(
  "targetHostInput",
) as HTMLInputElement;
const targetPortInput = document.getElementById(
  "targetPortInput",
) as HTMLInputElement;
const tabsBar = document.getElementById("tabsBar") as HTMLDivElement;
const mainContainer = document.getElementById(
  "mainContainer",
) as HTMLDivElement;

form.addEventListener("submit", (e: SubmitEvent) => {
  e.preventDefault();
  const label = labelInput.value;
  const inspectorPort = Number(inspectorPortInput.value);
  const targetHost = targetHostInput.value || "127.0.0.1";
  const targetPort = Number(targetPortInput.value);

  if (!inspectorPort || !targetPort) {
    return;
  }

  vscode.postMessage({
    type: "addTunnel",
    payload: { label, inspectorPort, targetHost, targetPort },
  });

  labelInput.value = "";
  inspectorPortInput.value = "";
  targetPortInput.value = "";
});

window.addEventListener(
  "message",
  (event: MessageEvent<ExtensionToWebviewMessage>) => {
    const msg = event.data;
    switch (msg.type) {
      case "init": {
        state.tunnels = msg.tunnels;
        state.logsByTunnel = msg.logsByTunnel;
        if (!state.activeTunnelId && state.tunnels.length > 0) {
          state.activeTunnelId = state.tunnels[0].id;
        }
        renderAll();
        break;
      }
      case "tunnelsUpdated": {
        const prevIds = new Set(state.tunnels.map((t) => t.id));
        state.tunnels = msg.tunnels;
        const newlyAdded = state.tunnels.find((t) => !prevIds.has(t.id));
        if (newlyAdded) {
          state.activeTunnelId = newlyAdded.id;
          state.logsByTunnel[newlyAdded.id] =
            state.logsByTunnel[newlyAdded.id] ?? [];
          state.selectedExchangeId = null;
        } else if (!state.tunnels.some((t) => t.id === state.activeTunnelId)) {
          state.activeTunnelId = state.tunnels[0]?.id ?? null;
          state.selectedExchangeId = null;
        }
        renderAll();
        break;
      }
      case "exchangeAdded": {
        const ex = msg.exchange;
        const list = state.logsByTunnel[ex.tunnelId] ?? [];
        list.unshift(ex);
        if (list.length > 300) {
          list.pop();
        }
        state.logsByTunnel[ex.tunnelId] = list;
        renderTabs();
        if (ex.tunnelId === state.activeTunnelId) {
          renderWorkspace();
        }
        break;
      }
      case "exchangeUpdated": {
        const ex = msg.exchange;
        const list = state.logsByTunnel[ex.tunnelId] ?? [];
        const idx = list.findIndex((item) => item.id === ex.id);
        if (idx !== -1) {
          list[idx] = ex;
        }
        if (ex.tunnelId === state.activeTunnelId) {
          renderWorkspace();
        }
        break;
      }
      case "logsCleared": {
        state.logsByTunnel[msg.tunnelId] = [];
        if (msg.tunnelId === state.activeTunnelId) {
          state.selectedExchangeId = null;
          renderTabs();
          renderWorkspace();
        }
        break;
      }
    }
  },
);

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatBody(raw?: string): string {
  if (!raw) {
    return "(empty)";
  }
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

function statusClass(code?: number): string {
  if (!code) {
    return "";
  }
  if (code >= 500) {
    return "status-5xx";
  }
  if (code >= 400) {
    return "status-4xx";
  }
  if (code >= 300) {
    return "status-3xx";
  }
  if (code >= 200) {
    return "status-2xx";
  }
  return "";
}

function renderAll(): void {
  renderTabs();
  renderWorkspace();
}

function renderTabs(): void {
  if (state.tunnels.length === 0) {
    tabsBar.innerHTML = "";
    return;
  }

  tabsBar.innerHTML = state.tunnels
    .map((t) => {
      const count = (state.logsByTunnel[t.id] ?? []).length;
      const activeClass = t.id === state.activeTunnelId ? "active" : "";
      return `
          <div class="tab ${activeClass}" data-tab-id="${esc(t.id)}">
            <span class="dot ${esc(t.status)}" title="${esc(t.status)}"></span>
            <span>${esc(t.label)} (:${t.inspectorPort} → :${t.targetPort})</span>
            <span class="badge">${count}</span>
            <span class="tab-close" data-close-id="${esc(t.id)}" title="Remove tunnel">✕</span>
          </div>
        `;
    })
    .join("");

  tabsBar.querySelectorAll<HTMLElement>(".tab").forEach((el) => {
    el.addEventListener("click", (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const closeId = target?.getAttribute("data-close-id");
      if (closeId) {
        e.stopPropagation();
        vscode.postMessage({ type: "removeTunnel", tunnelId: closeId });
        return;
      }
      state.activeTunnelId = el.getAttribute("data-tab-id");
      state.selectedExchangeId = null;
      renderAll();
    });
  });
}

function renderWorkspace(): void {
  const tunnel = state.tunnels.find((t) => t.id === state.activeTunnelId);
  if (!tunnel) {
    mainContainer.innerHTML =
      '<div class="empty-state">Add a tunnel above (e.g., Inspector Port <b>9000</b> → App Port <b>3000</b>), then send requests to <code>http://127.0.0.1:9000</code>.</div>';
    return;
  }

  const allLogs = state.logsByTunnel[tunnel.id] ?? [];
  const q = state.filterText.trim().toLowerCase();
  const filteredLogs = q
    ? allLogs.filter(
        (l) =>
          l.url.toLowerCase().includes(q) ||
          l.method.toLowerCase().includes(q) ||
          String(l.statusCode ?? "").includes(q),
      )
    : allLogs;

  const selected =
    allLogs.find((l) => l.id === state.selectedExchangeId) ?? null;

  mainContainer.innerHTML = `
      <div class="tunnel-toolbar">
        <div class="toolbar-left">
          <span>Listening: <code>http://127.0.0.1:${tunnel.inspectorPort}</code> → <code>${esc(tunnel.targetHost)}:${tunnel.targetPort}</code></span>
          ${tunnel.error ? `<span class="error-banner">⚠ ${esc(tunnel.error)}</span>` : ""}
        </div>
        <div class="toolbar-right">
          <input id="filterInput" type="text" placeholder="Filter URL, method, status..." value="${esc(state.filterText)}" />
          <button id="toggleBtn" class="secondary">${tunnel.status === "running" ? "Stop" : "Start"}</button>
          <button id="clearBtn" class="secondary">Clear Logs</button>
        </div>
      </div>
      <div class="workspace">
        <div class="pane-list">
          ${
            filteredLogs.length === 0
              ? '<div class="empty-state">No captured requests yet.</div>'
              : `<table>
                  <thead>
                    <tr>
                      <th>Method</th>
                      <th>Status</th>
                      <th>Path</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${filteredLogs
                      .map(
                        (ex) => `
                      <tr class="${ex.id === state.selectedExchangeId ? "selected" : ""}" data-ex-id="${esc(ex.id)}">
                        <td><b>${esc(ex.method)}</b></td>
                        <td class="${statusClass(ex.statusCode)}">${ex.statusCode ?? "..."}</td>
                        <td title="${esc(ex.url)}">${esc(ex.url)}</td>
                        <td>${ex.durationMs != null ? `${ex.durationMs} ms` : "..."}</td>
                      </tr>
                    `,
                      )
                      .join("")}
                  </tbody>
                </table>`
          }
        </div>
        <div class="pane-detail">
          ${renderDetail(selected)}
        </div>
      </div>
    `;

  const filterInput = document.getElementById(
    "filterInput",
  ) as HTMLInputElement | null;
  filterInput?.addEventListener("input", (e: Event) => {
    const input = e.target as HTMLInputElement;
    const pos = input.selectionStart ?? input.value.length;
    state.filterText = input.value;
    renderWorkspace();
    const nextInput = document.getElementById(
      "filterInput",
    ) as HTMLInputElement | null;
    if (nextInput) {
      nextInput.focus();
      nextInput.setSelectionRange(pos, pos);
    }
  });

  document.getElementById("toggleBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "toggleTunnel", tunnelId: tunnel.id });
  });

  document.getElementById("clearBtn")?.addEventListener("click", () => {
    vscode.postMessage({ type: "clearLogs", tunnelId: tunnel.id });
  });

  mainContainer
    .querySelectorAll<HTMLTableRowElement>("tr[data-ex-id]")
    .forEach((row) => {
      row.addEventListener("click", () => {
        state.selectedExchangeId = row.getAttribute("data-ex-id");
        renderWorkspace();
      });
    });

  mainContainer.querySelectorAll<HTMLElement>(".detail-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const nextTab = tab.getAttribute("data-detail-tab") as DetailTab | null;
      if (nextTab) {
        state.detailTab = nextTab;
        renderWorkspace();
      }
    });
  });
}

function renderDetail(ex: CapturedExchange | null): string {
  if (!ex) {
    return '<div class="empty-state">Select a request on the left to inspect headers and payloads.</div>';
  }

  let bodyHtml = "";
  if (state.detailTab === "headers") {
    bodyHtml = `
        <div class="kv-section">
          <div class="kv-title">General</div>
          <div class="kv-grid">
            <div class="kv-key">Request URL</div><div class="kv-val">${esc(ex.method)} ${esc(ex.url)}</div>
            <div class="kv-key">Status</div><div class="kv-val">${esc(ex.statusCode ?? "Pending")} ${esc(ex.statusMessage ?? "")}</div>
            <div class="kv-key">Duration</div><div class="kv-val">${ex.durationMs != null ? `${ex.durationMs} ms` : "Pending"}</div>
            <div class="kv-key">Timestamp</div><div class="kv-val">${new Date(ex.timestamp).toLocaleTimeString()}</div>
          </div>
        </div>
        ${renderHeadersSection("Request Headers", ex.requestHeaders)}
        ${renderHeadersSection("Response Headers", ex.responseHeaders)}
      `;
  } else if (state.detailTab === "reqBody") {
    bodyHtml = `<pre>${esc(formatBody(ex.requestBody))}</pre>`;
  } else {
    bodyHtml = `<pre>${esc(formatBody(ex.responseBody))}</pre>`;
  }

  return `
      <div class="detail-tabs">
        <div class="detail-tab ${state.detailTab === "headers" ? "active" : ""}" data-detail-tab="headers">Headers</div>
        <div class="detail-tab ${state.detailTab === "reqBody" ? "active" : ""}" data-detail-tab="reqBody">Request Body (${ex.requestSize || 0} B)</div>
        <div class="detail-tab ${state.detailTab === "resBody" ? "active" : ""}" data-detail-tab="resBody">Response Body (${ex.responseSize || 0} B)</div>
      </div>
      <div class="detail-body">${bodyHtml}</div>
    `;
}

function renderHeadersSection(
  title: string,
  headers?: Record<string, string | string[] | undefined>,
): string {
  if (!headers || Object.keys(headers).length === 0) {
    return `<div class="kv-section"><div class="kv-title">${title}</div><div>(none)</div></div>`;
  }
  const rows = Object.entries(headers)
    .map(
      ([k, v]) =>
        `<div class="kv-key">${esc(k)}</div><div class="kv-val">${esc(Array.isArray(v) ? v.join(", ") : v)}</div>`,
    )
    .join("");
  return `<div class="kv-section"><div class="kv-title">${title}</div><div class="kv-grid">${rows}</div></div>`;
}

vscode.postMessage({ type: "ready" });
