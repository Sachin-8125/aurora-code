import * as vscode from "vscode";
import { ChatStore } from "./chatStore";
import { SidebarProvider } from "./sidebarProvider";

let store: ChatStore | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel("Aurora Code");
  store = new ChatStore(ctx.globalState);
  const provider = new SidebarProvider(ctx, store, log);

  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    50,
  );
  status.command = "auroraCode.sidebar.focus";
  const paint = (s: { busy: boolean; label: string; error?: string }) => {
    status.text = `${s.busy ? "$(sync~spin)" : s.error ? "$(warning)" : "$(comment-discussion)"} Arena ${s.label}`;
    status.tooltip =
      s.error ?? (s.busy ? "Arena is answering…" : "Open Aurora Code");
    status.backgroundColor =
      s.error && !s.busy
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
  };
  paint({
    busy: false,
    label:
      vscode.workspace
        .getConfiguration("auroraCode")
        .get<string>("defaultMode") ?? "auto",
  });
  status.show();

  const reg = vscode.commands.registerCommand;
  ctx.subscriptions.push(
    log,
    status,
    provider,
    provider.onStatus(paint),
    {
      dispose: () => {
        void store?.flush();
      },
    },
    vscode.window.registerWebviewViewProvider(
      SidebarProvider.viewType,
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
      },
    ),
    reg("auroraCode.setApiKey", () => provider.setApiKey()),
    reg("auroraCode.clearApiKey", () => provider.clearApiKey()),
    reg("auroraCode.newChat", () => provider.newChat()),
    reg("auroraCode.history", () => provider.showHistory()),
    reg("auroraCode.deleteChat", () => provider.deleteChat()),
    reg("auroraCode.attachSelection", () =>
      provider.attachFromCommand("selection"),
    ),
    reg("auroraCode.attachFile", (uri?: unknown) =>
      provider.attachFromCommand(
        "file",
        uri instanceof vscode.Uri ? uri : undefined,
      ),
    ),
    reg("auroraCode.openLog", () => log.show(true)),
  );
}

export function deactivate(): Thenable<void> | undefined {
  return store?.flush();
}