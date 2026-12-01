import { randomUUID } from "crypto";
import type * as vscode from "vscode";
import type { ChatMessage, Conversation } from "./protocol";

const KEY = "auroraCode.conversations.v1";
const MAX_CONVERSATIONS = 30;
const MAX_MESSAGES = 200;
const SAVE_DELAY_MS = 400;

const blank = (): Conversation => ({
  id: randomUUID(),
  title: "New chat",
  messages: [],
  updatedAt: Date.now(),
});

export class ChatStore {
  private conversations: Conversation[];
  private activeId: string;
  private saveTimer?: NodeJS.Timeout;

  constructor(private readonly memento: vscode.Memento) {
    const saved = memento.get<Conversation[]>(KEY, []);

    this.conversations = saved.map((c) => ({
      ...c,
      messages: c.messages.map(
        (m): ChatMessage =>
          m.status === "streaming"
            ? {
                ...m,
                status: "error",
                error: {
                  kind: "network",
                  message: "This answer was interrupted when VS Code closed.",
                },
              }
            : m,
      ),
    }));
    if (this.conversations.length === 0) this.conversations.push(blank());
    this.conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    this.activeId = this.conversations[0].id;
  }

  active(): Conversation {
    return (
      this.conversations.find((c) => c.id === this.activeId) ??
      this.conversations[0]
    );
  }
  get(id: string) {
    return this.conversations.find((c) => c.id === id);
  }
  list(): Conversation[] {
    return [...this.conversations].sort((a, b) => b.updatedAt - a.updatedAt);
  }
  getMessage(convId: string, msgId: string) {
    return this.get(convId)?.messages.find((m) => m.id === msgId);
  }

  switchTo(id: string): boolean {
    if (!this.get(id)) return false;
    this.activeId = id;
    return true;
  }

  create(): Conversation {
    const current = this.active();
    if (current.messages.length === 0) return current;
    const conv = blank();
    this.conversations.unshift(conv);
    this.activeId = conv.id;
    this.prune();
    this.scheduleSave();
    return conv;
  }

  remove(id: string) {
    this.conversations = this.conversations.filter((c) => c.id !== id);
    if (this.conversations.length === 0) this.conversations.push(blank());
    if (!this.get(this.activeId)) this.activeId = this.list()[0].id;
    this.scheduleSave();
  }

  add(convId: string, message: ChatMessage) {
    const conv = this.get(convId);
    if (!conv) return;
    conv.messages.push(message);
    if (conv.messages.length > MAX_MESSAGES)
      conv.messages.splice(0, conv.messages.length - MAX_MESSAGES);
    if (message.role === "user" && conv.title === "New chat") {
      const first =
        message.text.split("\n").find((l) => l.trim()) ??
        message.attachments?.[0]?.label ??
        "New chat";
      conv.title = first.trim().slice(0, 48);
    }
    this.touch(conv);
  }

  patch(
    convId: string,
    msgId: string,
    patch: Partial<ChatMessage>,
  ): ChatMessage | undefined {
    const conv = this.get(convId);
    const msg = conv?.messages.find((m) => m.id === msgId);
    if (!conv || !msg) return undefined;
    Object.assign(msg, patch);
    this.touch(conv);
    return msg;
  }

  appendText(convId: string, msgId: string, piece: string) {
    const conv = this.get(convId);
    const msg = conv?.messages.find((m) => m.id === msgId);
    if (!conv || !msg) return;
    msg.text += piece;
    this.touch(conv);
  }

  removeMessage(convId: string, msgId: string) {
    const conv = this.get(convId);
    if (!conv) return;
    conv.messages = conv.messages.filter((m) => m.id !== msgId);
    this.touch(conv);
  }

  flush(): Thenable<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    return this.memento.update(KEY, this.conversations);
  }

  private touch(conv: Conversation) {
    conv.updatedAt = Date.now();
    this.scheduleSave();
  }

  private prune() {
    if (this.conversations.length > MAX_CONVERSATIONS) {
      this.conversations = this.list().slice(0, MAX_CONVERSATIONS);
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.memento.update(KEY, this.conversations);
    }, SAVE_DELAY_MS);
  }
}