import * as vscode from "vscode";
import { ChatStore } from "./chatStore";
import { SidebarProvider } from "./sidebarProvider";

let store: ChatStore | undefined;

export function activate(ctx: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel("Arena Chat");
  store = new ChatStore(ctx.globalState);
  const provider = new SidebarProvider(ctx, store, log);

  const status = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    50,
  );
  status.command = "arenaChat.sidebar.focus";
  const paint = (s: { busy: boolean; label: string; error?: string }) => {
    status.text = `${s.busy ? "$(sync~spin)" : s.error ? "$(warning)" : "$(comment-discussion)"} Arena ${s.label}`;
    status.tooltip =
      s.error ?? (s.busy ? "Arena is answering…" : "Open Arena Chat");
    status.backgroundColor =
      s.error && !s.busy
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
  };
  paint({
    busy: false,
    label:
      vscode.workspace
        .getConfiguration("arenaChat")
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
    reg("arenaChat.setApiKey", () => provider.setApiKey()),
    reg("arenaChat.clearApiKey", () => provider.clearApiKey()),
    reg("arenaChat.newChat", () => provider.newChat()),
    reg("arenaChat.history", () => provider.showHistory()),
    reg("arenaChat.deleteChat", () => provider.deleteChat()),
    reg("arenaChat.attachSelection", () =>
      provider.attachFromCommand("selection"),
    ),
    reg("arenaChat.attachFile", (uri?: unknown) =>
      provider.attachFromCommand(
        "file",
        uri instanceof vscode.Uri ? uri : undefined,
      ),
    ),
    reg("arenaChat.openLog", () => log.show(true)),
  );
}

export function deactivate(): Thenable<void> | undefined {
  return store?.flush();
}