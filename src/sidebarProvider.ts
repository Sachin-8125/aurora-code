import * as vscode from "vscode";
import { randomBytes, randomUUID } from "crypto";
import {
  ArenaError,
  fetchModels,
  streamChat,
  type ApiMessage,
} from "./arenaClient";
import { AttachError, fromEditor, fromUri, sanitize } from "./attachments";
import type { ChatStore } from "./chatStore";
import {
  isMode,
  type Attachment,
  type ChatMessage,
  type Conversation,
  type ErrorKind,
  type HostToWebview,
  type Mode,
  type ModelInfo,
  type WebviewToHost,
} from "./protocol";

const SECRET_KEY = "auroraCode.apiKey";
const MODE_KEY = "auroraCode.mode";
const MODEL_KEY = "auroraCode.selectedModel";
const FLUSH_MS = 40;

export interface StatusInfo {
  busy: boolean;
  label: string;
  error?: string;
}

interface Inflight {
  convId: string;
  messageId: string;
  abort: AbortController;
}

export class SidebarProvider
  implements vscode.WebviewViewProvider, vscode.Disposable
{
  static readonly viewType = "auroraCode.sidebar";

  private view?: vscode.WebviewView;
  private ready = false;
  private queue: HostToWebview[] = [];
  private inflight?: Inflight;
  private modelsAbort?: AbortController;
  private models: ModelInfo[] = [];
  private modelsLoading = false;
  private modelsError?: string;
  private flushTimer?: NodeJS.Timeout;
  private dirty?: { convId: string; id: string };
  private lastError?: string;
  private readonly statusEmitter = new vscode.EventEmitter<StatusInfo>();
  private readonly configListener: vscode.Disposable;
  readonly onStatus = this.statusEmitter.event;

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly store: ChatStore,
    private readonly log: vscode.OutputChannel,
  ) {
    this.configListener = vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("auroraCode.baseUrl")) {
        this.models = [];
        this.modelsError = undefined;
        void this.loadModels(true);
      } else if (
        e.affectsConfiguration("auroraCode.model") ||
        e.affectsConfiguration("auroraCode.defaultMode")
      ) {
        this.emitStatus();
        void this.pushState();
      }
    });
  }

  // ---- view lifecycle -------------------------------------------------------

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    this.ready = false;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.ctx.extensionUri, "dist"),
        vscode.Uri.joinPath(this.ctx.extensionUri, "media"),
      ],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => {
      void this.onMessage(m);
    });
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
    });
    this.emitStatus();
  }

  dispose() {
    this.inflight?.abort.abort();
    this.modelsAbort?.abort();
    this.configListener.dispose();
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.statusEmitter.dispose();
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString("hex");
    const script = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "dist", "webview.js"),
    );
    const style = webview.asWebviewUri(
      vscode.Uri.joinPath(this.ctx.extensionUri, "media", "webview.css"),
    );
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} data:`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${style}">
<title>Aurora Code</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  // ---- settings helpers -----------------------------------------------------

  private cfg() {
    return vscode.workspace.getConfiguration("auroraCode");
  }
  private baseUrl(): string {
    return (
      this.cfg().get<string>("baseUrl") || "https://api.preview.arena.ai/v1"
    );
  }
  private modelOverride(): string {
    return (this.cfg().get<string>("model") ?? "").trim();
  }
  private get selectedModel(): string {
    return (this.ctx.globalState.get<string>(MODEL_KEY) ?? "").trim();
  }
  private activeModel(): string {
    return this.modelOverride() || this.selectedModel || this.mode;
  }
  private maxKB(): number {
    return Math.min(
      512,
      Math.max(1, this.cfg().get<number>("maxAttachmentKB") ?? 64),
    );
  }
  private get mode(): Mode {
    const saved = this.ctx.globalState.get<string>(MODE_KEY);
    if (isMode(saved)) return saved;
    const def = this.cfg().get<string>("defaultMode");
    return isMode(def) ? def : "auto";
  }

  // ---- messaging ------------------------------------------------------------

  private post(msg: HostToWebview) {
    if (this.view && this.ready) void this.view.webview.postMessage(msg);
  }

  /** For messages that must not be lost if the view has not finished loading. */
  private postOrQueue(msg: HostToWebview) {
    if (this.view && this.ready) this.post(msg);
    else this.queue.push(msg);
  }

  private async pushState() {
    const hasKey = !!(await this.ctx.secrets.get(SECRET_KEY));
    const conv = this.store.active();
    if (this.view)
      this.view.description = conv.messages.length ? conv.title : undefined;
    this.post({
      type: "state",
      conversation: conv,
      mode: this.mode,
      selectedModel: this.selectedModel,
      models: this.models,
      modelsLoading: this.modelsLoading,
      modelsError: this.modelsError,
      busy: !!this.inflight,
      hasKey,
      modelOverride: this.modelOverride(),
      maxAttachmentKB: this.maxKB(),
    });
  }

  private emitStatus() {
    this.statusEmitter.fire({
      busy: !!this.inflight,
      label: this.activeModel(),
      error: this.lastError,
    });
  }

  private async loadModels(force = false) {
    const apiKey = await this.ctx.secrets.get(SECRET_KEY);
    if (!apiKey) {
      this.modelsAbort?.abort();
      this.models = [];
      this.modelsLoading = false;
      this.modelsError = undefined;
      this.post({ type: "models", models: [], loading: false });
      return;
    }
    if (this.modelsLoading && !force) return;

    this.modelsAbort?.abort();
    const abort = new AbortController();
    this.modelsAbort = abort;
    this.modelsLoading = true;
    this.modelsError = undefined;
    this.post({ type: "models", models: this.models, loading: true });

    try {
      const models = await fetchModels({
        baseUrl: this.baseUrl(),
        apiKey,
        signal: abort.signal,
        log: (line) => this.log.appendLine(line),
      });
      if (abort.signal.aborted) return;
      this.models = models;
      this.modelsLoading = false;
      this.modelsError = undefined;
      this.post({ type: "models", models: this.models, loading: false });
    } catch (err) {
      if (abort.signal.aborted) return;
      const described = describeError(err);
      this.modelsLoading = false;
      this.modelsError = described.message;
      this.log.appendLine(
        `models fetch error: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.post({
        type: "models",
        models: this.models,
        loading: false,
        error: this.modelsError,
      });
    }
  }

  private async onMessage(raw: unknown) {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as WebviewToHost;
    try {
      switch (msg.type) {
        case "ready":
          this.ready = true;
          await this.pushState();
          for (const q of this.queue.splice(0)) this.post(q);
          if (this.models.length === 0 && !this.modelsLoading) {
            void this.loadModels();
          }
          break;
        case "send":
          if (typeof msg.text === "string")
            await this.handleSend(msg.text, msg.mode, msg.attachments);
          break;
        case "stop":
          this.inflight?.abort.abort();
          break;
        case "retry":
          await this.handleRetry(msg.mode);
          break;
        case "attach":
          await this.handleAttachButton();
          break;
        case "setMode":
          if (isMode(msg.mode)) {
            await this.ctx.globalState.update(MODE_KEY, msg.mode);
            this.emitStatus();
          }
          break;
        case "setModel":
          if (typeof msg.model === "string") {
            await this.ctx.globalState.update(MODEL_KEY, msg.model.trim());
            this.emitStatus();
            await this.pushState();
          }
          break;
        case "refreshModels":
          await this.loadModels(true);
          break;
        case "copy":
          if (typeof msg.text === "string") {
            await vscode.env.clipboard.writeText(msg.text);
            vscode.window.setStatusBarMessage("Copied to clipboard", 1500);
          }
          break;
        case "insert":
          if (typeof msg.text === "string")
            await this.insertIntoEditor(msg.text);
          break;
        case "openLink":
          if (typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
            await vscode.env.openExternal(vscode.Uri.parse(msg.url));
          }
          break;
        case "setKey":
          await this.setApiKey();
          break;
      }
    } catch (err) {
      this.log.appendLine(
        `handler error (${msg.type}): ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
    }
  }

  // ---- sending --------------------------------------------------------------

  private async handleSend(
    text: string,
    modeIn: unknown,
    rawAttachments: unknown,
  ) {
    if (this.inflight) return;
    const body = text.trim();
    const attachments = sanitize(rawAttachments, this.maxKB());
    if (!body && attachments.length === 0) return;

    const apiKey = await this.ctx.secrets.get(SECRET_KEY);
    if (!apiKey) {
      // Give the draft back so nothing the person typed is lost.
      this.post({ type: "hasKey", hasKey: false });
      this.post({ type: "restoreDraft", text, attachments });
      return;
    }

    const mode = isMode(modeIn) ? modeIn : this.mode;
    await this.ctx.globalState.update(MODE_KEY, mode);
    this.lastError = undefined;

    const conv = this.store.active();
    const userMsg: ChatMessage = {
      id: randomUUID(),
      role: "user",
      text: body,
      status: "done",
      createdAt: Date.now(),
      attachments: attachments.length ? attachments : undefined,
    };
    this.store.add(conv.id, userMsg);
    this.post({ type: "message", message: userMsg });
    if (this.view) this.view.description = this.store.active().title;
    await this.runCompletion(conv.id, apiKey, mode);
  }

  private async handleRetry(modeIn: unknown) {
    if (this.inflight) return;
    const conv = this.store.active();
    const last = conv.messages[conv.messages.length - 1];
    if (
      !last ||
      last.role !== "assistant" ||
      last.status === "streaming" ||
      last.status === "done"
    )
      return;
    const apiKey = await this.ctx.secrets.get(SECRET_KEY);
    if (!apiKey) {
      this.post({ type: "hasKey", hasKey: false });
      return;
    }
    this.store.removeMessage(conv.id, last.id);
    this.lastError = undefined;
    await this.pushState();
    await this.runCompletion(
      conv.id,
      apiKey,
      isMode(modeIn) ? modeIn : this.mode,
    );
  }

  private async runCompletion(convId: string, apiKey: string, mode: Mode) {
    const conv = this.store.get(convId);
    if (!conv) return;
    const model = this.modelOverride() || this.selectedModel || mode;
    const assistant: ChatMessage = {
      id: randomUUID(),
      role: "assistant",
      text: "",
      status: "streaming",
      mode,
      createdAt: Date.now(),
    };
    this.store.add(convId, assistant);

    const abort = new AbortController();
    this.inflight = { convId, messageId: assistant.id, abort };
    this.post({ type: "message", message: assistant });
    this.post({ type: "busy", busy: true });
    this.emitStatus();

    const started = Date.now();
    try {
      const result = await streamChat({
        baseUrl: this.baseUrl(),
        apiKey,
        model,
        messages: this.buildApiMessages(conv, assistant.id),
        signal: abort.signal,
        onDelta: (piece) => this.onDelta(convId, assistant.id, piece),
        log: (line) => this.log.appendLine(line),
      });
      this.flushStream();
      this.log.appendLine(
        `done in ${Date.now() - started}ms model=${result.model ?? "-"} finish=${result.finishReason ?? "-"}`,
      );
      this.finishMessage(convId, assistant.id, {
        status: "done",
        model: result.model,
      });
    } catch (err) {
      this.flushStream();
      if (abort.signal.aborted) {
        this.finishMessage(convId, assistant.id, { status: "cancelled" });
      } else {
        const described = describeError(err);
        this.lastError = described.message;
        this.log.appendLine(
          `error kind=${described.kind} trace=${described.traceId ?? "-"}: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.finishMessage(convId, assistant.id, {
          status: "error",
          error: {
            kind: described.kind,
            message: described.message,
            traceId: described.traceId,
          },
        });
      }
    } finally {
      this.inflight = undefined;
      this.post({ type: "busy", busy: false });
      this.emitStatus();
    }
  }

  private onDelta(convId: string, id: string, piece: string) {
    this.store.appendText(convId, id, piece);
    this.dirty = { convId, id };
    if (!this.flushTimer)
      this.flushTimer = setTimeout(() => this.flushStream(), FLUSH_MS);
  }

  private flushStream() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const d = this.dirty;
    this.dirty = undefined;
    if (!d || d.convId !== this.store.active().id) return;
    const m = this.store.getMessage(d.convId, d.id);
    if (m) this.post({ type: "stream", id: m.id, text: m.text });
  }

  private finishMessage(
    convId: string,
    id: string,
    patch: Partial<ChatMessage>,
  ) {
    const m = this.store.patch(convId, id, patch);
    if (m && convId === this.store.active().id)
      this.post({ type: "message", message: m });
  }

  /** System prompt, then history within the character budget. Newest messages win. */
  private buildApiMessages(
    conv: Conversation,
    currentAssistantId: string,
  ): ApiMessage[] {
    const rendered: ApiMessage[] = [];
    for (const m of conv.messages) {
      if (m.id === currentAssistantId) continue;
      if (m.role === "assistant" && (m.status !== "done" || !m.text)) continue;
      const content = m.role === "user" ? renderUserContent(m) : m.text;
      const prev = rendered[rendered.length - 1];
      if (prev && prev.role === m.role) prev.content += `\n\n${content}`;
      else rendered.push({ role: m.role, content });
    }

    const budget = Math.max(
      4000,
      this.cfg().get<number>("maxContextChars") ?? 120000,
    );
    const kept: ApiMessage[] = [];
    let used = 0;
    for (let i = rendered.length - 1; i >= 0; i--) {
      const size = rendered[i].content.length;
      if (kept.length > 0 && used + size > budget) break;
      kept.unshift(rendered[i]);
      used += size;
    }
    if (kept.length < rendered.length) {
      this.log.appendLine(
        `context trimmed: sending ${kept.length} of ${rendered.length} messages (${used} chars)`,
      );
    }

    const system = (this.cfg().get<string>("systemPrompt") ?? "").trim();
    return system ? [{ role: "system", content: system }, ...kept] : kept;
  }

  // ---- attachments ----------------------------------------------------------

  private async handleAttachButton() {
    const maxKB = this.maxKB();
    const editor =
      vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
    type Item = vscode.QuickPickItem & { run: () => Promise<Attachment> };
    const items: Item[] = [];

    if (editor && !editor.selection.isEmpty) {
      const preview = fromEditor(editor, "selection", maxKB);
      items.push({
        label: "$(selection) Selection",
        description: preview.label,
        run: async () => preview,
      });
    }
    if (
      editor &&
      (editor.document.uri.scheme === "file" || editor.document.isUntitled)
    ) {
      const name = editor.document.isUntitled
        ? "Untitled"
        : vscode.workspace.asRelativePath(editor.document.uri, false);
      items.push({
        label: "$(file) Current file",
        description: name,
        run: async () => fromEditor(editor, "file", maxKB),
      });
    }
    items.push({
      label: "$(folder-opened) Choose a file…",
      run: async () => {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          canSelectFolders: false,
          defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          openLabel: "Attach",
        });
        if (!picked?.[0]) throw new AttachError("");
        return fromUri(picked[0], maxKB);
      },
    });

    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: "Attach to your next message",
    });
    if (!pick) return;
    try {
      this.post({ type: "attached", attachment: await pick.run() });
    } catch (err) {
      if (err instanceof AttachError && err.message)
        this.post({ type: "attachError", message: err.message });
      else if (!(err instanceof AttachError)) throw err;
    }
  }

  async attachFromCommand(kind: "selection" | "file", uri?: vscode.Uri) {
    try {
      let attachment: Attachment;
      if (uri) {
        attachment = await fromUri(uri, this.maxKB());
      } else {
        const editor = vscode.window.activeTextEditor;
        if (!editor) throw new AttachError("Open a file first.");
        attachment = fromEditor(editor, kind, this.maxKB());
      }
      await vscode.commands.executeCommand("auroraCode.sidebar.focus");
      this.postOrQueue({ type: "attached", attachment });
      this.postOrQueue({ type: "focusComposer" });
    } catch (err) {
      if (err instanceof AttachError)
        void vscode.window.showWarningMessage(err.message);
      else throw err;
    }
  }

  private async insertIntoEditor(text: string) {
    const editor =
      vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
    if (!editor) {
      void vscode.window.showWarningMessage(
        "Open a file to insert the code into.",
      );
      return;
    }
    await editor.edit((b) => b.replace(editor.selection, text));
  }

  // ---- commands -------------------------------------------------------------

  async setApiKey() {
    const key = await vscode.window.showInputBox({
      title: "Arena API key",
      prompt:
        "Paste a key from the Keys page of the Arena API dashboard. It is stored in VS Code’s secret storage.",
      password: true,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : "Enter a key"),
    });
    if (!key) return;
    await this.ctx.secrets.store(SECRET_KEY, key.trim());
    this.lastError = undefined;
    this.post({ type: "hasKey", hasKey: true });
    this.emitStatus();
    void this.loadModels(true);
  }

  async clearApiKey() {
    await this.ctx.secrets.delete(SECRET_KEY);
    this.modelsAbort?.abort();
    this.models = [];
    this.modelsLoading = false;
    this.modelsError = undefined;
    this.post({ type: "hasKey", hasKey: false });
    this.post({ type: "models", models: [], loading: false });
    void vscode.window.showInformationMessage("Arena API key removed.");
  }

  async newChat() {
    this.inflight?.abort.abort();
    this.store.create();
    await this.pushState();
    this.post({ type: "focusComposer" });
  }

  async showHistory() {
    const items = this.store.list().map((c) => ({
      label: c.title,
      description: new Date(c.updatedAt).toLocaleString(),
      detail: `${c.messages.length} messages`,
      id: c.id,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: "Switch conversation",
    });
    if (!pick) return;
    this.inflight?.abort.abort();
    this.store.switchTo(pick.id);
    await this.pushState();
  }

  async deleteChat() {
    const items = this.store.list().map((c) => ({
      label: c.title,
      description: new Date(c.updatedAt).toLocaleString(),
      detail: `${c.messages.length} messages`,
      id: c.id,
    }));
    const pick = await vscode.window.showQuickPick(items, {
      placeHolder: "Delete which conversation?",
    });
    if (!pick) return;
    if (this.inflight?.convId === pick.id) this.inflight.abort.abort();
    this.store.remove(pick.id);
    await this.pushState();
  }
}

// ---- helpers ----------------------------------------------------------------

function fenceFor(content: string): string {
  const longest = Math.max(
    0,
    ...(content.match(/`+/g) ?? []).map((r) => r.length),
  );
  return "`".repeat(Math.max(3, longest + 1));
}

function renderUserContent(m: ChatMessage): string {
  const parts: string[] = [];
  for (const a of m.attachments ?? []) {
    const fence = fenceFor(a.content);
    const note = a.truncated ? " (truncated)" : "";
    parts.push(
      `${a.label}${note}:\n${fence}${a.language}\n${a.content}\n${fence}`,
    );
  }
  if (m.text) parts.push(m.text);
  return parts.join("\n\n");
}

function describeError(err: unknown): {
  kind: ErrorKind;
  message: string;
  traceId?: string;
} {
  if (err instanceof ArenaError) {
    const traceId = err.traceId;
    switch (err.kind) {
      case "auth":
        return {
          kind: "auth",
          message: "Arena rejected the API key. Set a new key to continue.",
          traceId,
        };
      case "rate": {
        const dim = err.rateDimension ? ` (${err.rateDimension})` : "";
        const wait =
          err.retryAfterSec !== undefined
            ? `Try again in ${err.retryAfterSec}s.`
            : "Try again shortly.";
        return {
          kind: "rate",
          message: `Rate limit reached${dim}. ${wait}`,
          traceId,
        };
      }
      case "context":
        return {
          kind: "context",
          message:
            "This conversation is too long for the model Arena chose. Start a new chat or attach less.",
          traceId,
        };
      case "provider":
        return {
          kind: "provider",
          message:
            "Arena could not get an answer from a model provider. Retry, or pick a different mode.",
          traceId,
        };
      case "network":
        return { kind: "network", message: err.message, traceId };
      default:
        return { kind: "request", message: err.message, traceId };
    }
  }
  return {
    kind: "request",
    message: `Something went wrong: ${err instanceof Error ? err.message : String(err)}`,
  };
}