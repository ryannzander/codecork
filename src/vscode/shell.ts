/** The shell webview panel: creates it, loads the bundled UI, and passes messages both ways. */
import * as vscode from "vscode";
import type { ToHost, ToShell } from "../shell/protocol";

export class Shell implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private live = false;
  private readonly received = new vscode.EventEmitter<ToHost>();
  /** Messages from the UI. `ready` arrives each time the webview (re)loads. */
  readonly onMessage = this.received.event;
  private readonly closed = new vscode.EventEmitter<void>();
  readonly onDidClose = this.closed.event;

  constructor(private readonly extensionUri: vscode.Uri) {}

  get column(): vscode.ViewColumn | undefined {
    return this.panel?.viewColumn;
  }

  get visible(): boolean {
    return this.panel !== undefined;
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal(undefined, false);
      this.post({ type: "focus" });
      return;
    }
    const dist = vscode.Uri.joinPath(this.extensionUri, "dist");
    const panel = vscode.window.createWebviewPanel("codecork.shell", "CodeCork", { viewColumn: vscode.ViewColumn.One, preserveFocus: false }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist],
    });
    const script = panel.webview.asWebviewUri(vscode.Uri.joinPath(dist, "shell.js"));
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
    panel.webview.html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src http: https:; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>html, body { background: #141414; }</style>
</head>
<body>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    panel.webview.onDidReceiveMessage((msg: ToHost) => {
      if (msg?.type === "ready") this.live = true;
      this.received.fire(msg);
    });
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.live = false;
      this.closed.fire();
    });
    this.panel = panel;
  }

  post(msg: ToShell): void {
    if (this.live) void this.panel?.webview.postMessage(msg);
  }

  dispose(): void {
    this.panel?.dispose();
    this.received.dispose();
    this.closed.dispose();
  }
}
