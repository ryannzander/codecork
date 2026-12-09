/** The lean look from the PRD, applied as workspace settings so other projects keep their layout. */
import * as vscode from "vscode";

const LEAN: Record<string, unknown> = {
  "workbench.activityBar.location": "hidden",
  "editor.minimap.enabled": false,
  "breadcrumbs.enabled": false,
  "window.commandCenter": false,
  // Alt is the lasso key; it must not also move focus to the menu bar on Windows and Linux.
  "window.customMenuBarAltFocus": false,
};

const STATE_KEY = "codecork.lean.applied";

function target(mode: string): vscode.ConfigurationTarget | null {
  if (mode === "user") return vscode.ConfigurationTarget.Global;
  if (mode === "workspace") return vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : null;
  return null;
}

export async function applyLean(context: vscode.ExtensionContext, force = false): Promise<void> {
  const mode = vscode.workspace.getConfiguration("codecork").get<string>("leanLayout", "workspace");
  const where = target(force && mode === "off" ? "workspace" : mode);
  if (where === null) return;
  // Applied once per workspace; after that the user's own changes win.
  if (!force && context.workspaceState.get<boolean>(STATE_KEY)) return;
  const config = vscode.workspace.getConfiguration();
  for (const [key, value] of Object.entries(LEAN)) {
    try {
      await config.update(key, value, where);
    } catch {
      // A setting this VS Code version does not know is not worth failing over.
    }
  }
  await context.workspaceState.update(STATE_KEY, true);
}

export async function restoreLayout(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  for (const key of Object.keys(LEAN)) {
    for (const where of [vscode.ConfigurationTarget.Workspace, vscode.ConfigurationTarget.Global]) {
      const info = config.inspect(key);
      const set = where === vscode.ConfigurationTarget.Workspace ? info?.workspaceValue : info?.globalValue;
      if (set !== undefined && set === LEAN[key]) {
        try {
          await config.update(key, undefined, where);
        } catch {
          /* no workspace open */
        }
      }
    }
  }
  // Stay restored: do not re-apply on the next start.
  await context.workspaceState.update(STATE_KEY, true);
}
