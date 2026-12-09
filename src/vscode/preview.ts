/** The preview panel: a webview holding one iframe on the proxy, with a thin address strip. */
import * as vscode from "vscode";

export class PreviewPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private origin = "";
  private readonly closed = new vscode.EventEmitter<void>();
  readonly onDidClose = this.closed.event;

  get column(): vscode.ViewColumn | undefined {
    return this.panel?.viewColumn;
  }

  get visible(): boolean {
    return this.panel !== undefined;
  }

  /** Opens the panel beside the editor, or brings the existing one forward. */
  show(origin: string): void {
    this.origin = origin.replace(/\/$/, "");
    if (this.panel) {
      this.panel.reveal(undefined, true);
      void this.panel.webview.postMessage({ type: "origin", origin: this.origin });
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "codecork.preview",
      "Preview",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true },
    );
    panel.webview.html = this.html();
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.closed.fire();
    });
    this.panel = panel;
  }

  /** The page inside the iframe navigated (reported by the overlay). */
  setUrl(url: string): void {
    void this.panel?.webview.postMessage({ type: "url", url });
  }

  reload(): void {
    void this.panel?.webview.postMessage({ type: "reload" });
  }

  private html(): string {
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    const origin = JSON.stringify(this.origin);
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
  html, body { height: 100%; margin: 0; padding: 0; overflow: hidden; background: var(--vscode-editor-background); }
  .bar { height: 26px; display: flex; align-items: center; gap: 4px; padding: 0 6px; box-sizing: border-box;
    border-bottom: 1px solid var(--vscode-panel-border, transparent); font: 12px var(--vscode-font-family); }
  button { all: unset; width: 20px; height: 20px; line-height: 20px; text-align: center; border-radius: 4px; cursor: pointer;
    color: var(--vscode-foreground); opacity: .7; }
  button:hover { background: var(--vscode-toolbar-hoverBackground); opacity: 1; }
  input { flex: 1; min-width: 0; height: 20px; box-sizing: border-box; border: 1px solid transparent; border-radius: 4px; padding: 0 6px;
    background: transparent; color: var(--vscode-foreground); font: inherit; outline: none; opacity: .8; }
  input:hover, input:focus { background: var(--vscode-input-background); border-color: var(--vscode-focusBorder); opacity: 1; }
  iframe { display: block; width: 100%; height: calc(100% - 26px); border: 0; background: #fff; }
</style>
</head>
<body>
<div class="bar">
  <button id="reload" title="Reload">&#x21bb;</button>
  <input id="path" spellcheck="false" aria-label="Path" value="/">
</div>
<iframe id="frame" allow="clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">
  let origin = ${origin};
  const frame = document.getElementById("frame");
  const path = document.getElementById("path");
  const go = (p) => { frame.src = origin + (p.startsWith("/") ? p : "/" + p); };
  go("/");
  document.getElementById("reload").addEventListener("click", () => go(path.value || "/"));
  path.addEventListener("keydown", (e) => { if (e.key === "Enter") { go(path.value || "/"); frame.focus(); } });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (!m || typeof m.type !== "string") return;
    if (m.type === "url") {
      try { const u = new URL(m.url); if (document.activeElement !== path) path.value = u.pathname + u.search + u.hash; } catch {}
    } else if (m.type === "reload") {
      go(path.value || "/");
    } else if (m.type === "origin") {
      origin = m.origin; go(path.value || "/");
    }
  });
</script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
    this.closed.dispose();
  }
}
