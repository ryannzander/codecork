/**
 * The quiet look: VS Code's chrome is hidden and tinted to match the shell,
 * so the window reads as one dark surface with a chat and a preview. Written
 * as workspace settings by default, so other projects keep their layout.
 */
import * as vscode from "vscode";

const BG = "#141414";
const RAIL = "#101010";
const LINE = "#242424";
const CLEAR = "#00000000";

const COLORS: Record<string, string> = {
  "editor.background": BG,
  "editorGutter.background": BG,
  "editorLineNumber.foreground": "#444444",
  "editorLineNumber.activeForeground": "#8a8a8a",
  "editor.lineHighlightBackground": "#1a1a1a",
  "editor.lineHighlightBorder": CLEAR,
  "editorGroupHeader.tabsBackground": BG,
  "editorGroupHeader.noTabsBackground": BG,
  "editorGroupHeader.tabsBorder": CLEAR,
  "editorGroupHeader.border": CLEAR,
  "editorGroup.border": LINE,
  "tab.activeBackground": BG,
  "tab.inactiveBackground": BG,
  "tab.border": CLEAR,
  "tab.activeBorder": CLEAR,
  "tab.activeBorderTop": CLEAR,
  "tab.activeForeground": "#d0d0d0",
  "tab.inactiveForeground": "#6a6a6a",
  "titleBar.activeBackground": RAIL,
  "titleBar.inactiveBackground": RAIL,
  "titleBar.border": CLEAR,
  "titleBar.activeForeground": "#8a8a8a",
  "sideBar.background": RAIL,
  "sideBar.border": LINE,
  "sideBarSectionHeader.background": RAIL,
  "panel.background": BG,
  "panel.border": LINE,
  "statusBar.background": RAIL,
  "statusBar.border": CLEAR,
  "statusBar.foreground": "#6a6a6a",
  "breadcrumb.background": BG,
  "breadcrumb.foreground": "#6a6a6a",
  "breadcrumb.focusForeground": "#d0d0d0",
  "editorWidget.background": "#1c1c1c",
  "editorWidget.border": "#303030",
  "scrollbar.shadow": CLEAR,
  "scrollbarSlider.background": "#ffffff14",
  "scrollbarSlider.hoverBackground": "#ffffff24",
  "editorOverviewRuler.border": CLEAR,
  "focusBorder": "#3a3a3a",
  "editorIndentGuide.background1": "#1f1f1f",
  "editorIndentGuide.activeBackground1": "#303030",
  "sash.hoverBorder": "#3a3a3a",
};

const LEAN: Record<string, unknown> = {
  "workbench.colorTheme": "Default Dark Modern",
  "workbench.activityBar.location": "hidden",
  "workbench.statusBar.visible": false,
  // No tab strips: the shell has its own header, and the code pane names its file in the breadcrumb line.
  "workbench.editor.showTabs": "none",
  "workbench.editor.editorActionsLocation": "hidden",
  "workbench.layoutControl.enabled": false,
  "workbench.startupEditor": "none",
  "workbench.tips.enabled": false,
  "window.commandCenter": false,
  // Alt is the lasso key; it must not also move focus to the menu bar on Windows and Linux.
  "window.customMenuBarAltFocus": false,
  "breadcrumbs.enabled": true,
  "breadcrumbs.symbolPath": "off",
  "breadcrumbs.icons": false,
  "editor.minimap.enabled": false,
  "editor.stickyScroll.enabled": false,
  "editor.glyphMargin": false,
  "editor.folding": false,
  "editor.overviewRulerBorder": false,
  "editor.hideCursorInOverviewRuler": true,
  "editor.scrollbar.verticalScrollbarSize": 10,
  "editor.scrollbar.horizontalScrollbarSize": 10,
};

const COLOR_KEY = "workbench.colorCustomizations";
const STATE_KEY = "codecork.lean.applied";
/** Bumped when the look changes, so workspaces that have the old one get the new one once. */
const VERSION = 3;

function target(mode: string): vscode.ConfigurationTarget | null {
  if (mode === "user") return vscode.ConfigurationTarget.Global;
  if (mode === "workspace") return vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : null;
  return null;
}

function valueAt(config: vscode.WorkspaceConfiguration, key: string, where: vscode.ConfigurationTarget): unknown {
  const info = config.inspect(key);
  return where === vscode.ConfigurationTarget.Workspace ? info?.workspaceValue : info?.globalValue;
}

export async function applyLean(context: vscode.ExtensionContext, force = false): Promise<void> {
  const mode = vscode.workspace.getConfiguration("codecork").get<string>("leanLayout", "workspace");
  const where = target(force && mode === "off" ? "workspace" : mode);
  if (where === null) return;
  // Applied once (per workspace, or once in all for user settings); after that the user's own changes win.
  const memo = where === vscode.ConfigurationTarget.Global ? context.globalState : context.workspaceState;
  if (!force && memo.get<number | boolean>(STATE_KEY) === VERSION) return;
  const config = vscode.workspace.getConfiguration();
  const update = async (key: string, value: unknown): Promise<void> => {
    try {
      await config.update(key, value, where);
    } catch {
      // A setting this VS Code version does not know is not worth failing over.
    }
  };
  for (const [key, value] of Object.entries(LEAN)) await update(key, value);
  const colors = (valueAt(config, COLOR_KEY, where) as Record<string, string> | undefined) ?? {};
  await update(COLOR_KEY, { ...colors, ...COLORS });
  await memo.update(STATE_KEY, VERSION);
  // The explorer and the terminal panel are a keystroke away; they just do not start open.
  void vscode.commands.executeCommand("workbench.action.closeSidebar");
  void vscode.commands.executeCommand("workbench.action.closePanel");
}

export async function restoreLayout(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration();
  for (const where of [vscode.ConfigurationTarget.Workspace, vscode.ConfigurationTarget.Global]) {
    for (const key of Object.keys(LEAN)) {
      const set = valueAt(config, key, where);
      if (set !== undefined && set === LEAN[key]) {
        try {
          await config.update(key, undefined, where);
        } catch {
          /* no workspace open */
        }
      }
    }
    const colors = valueAt(config, COLOR_KEY, where) as Record<string, string> | undefined;
    if (colors) {
      const rest = Object.fromEntries(Object.entries(colors).filter(([key, value]) => COLORS[key] !== value));
      try {
        await config.update(COLOR_KEY, Object.keys(rest).length ? rest : undefined, where);
      } catch {
        /* no workspace open */
      }
    }
  }
  // Stay restored: do not re-apply on the next start.
  await context.workspaceState.update(STATE_KEY, VERSION);
  await context.globalState.update(STATE_KEY, VERSION);
}
