// Types shared by the extension host and the webview. No runtime imports here.

export type Mode = 'auto' | 'max' | 'fast' | 'cheap';
export const MODES: readonly Mode[] = ['auto', 'max', 'fast', 'cheap'];
export const isMode = (v: unknown): v is Mode => typeof v === 'string' && (MODES as readonly string[]).includes(v);

export type Role = 'user' | 'assistant';
export type Status = 'streaming' | 'done' | 'error' | 'cancelled';
export type ErrorKind = 'nokey' | 'auth' | 'rate' | 'context' | 'request' | 'provider' | 'network';

export interface Attachment {
  id: string;
  kind: 'selection' | 'file';
  /** Workspace-relative path, plus a line range for selections: "src/app.ts:12-30". */
  label: string;
  language: string;
  content: string;
  bytes: number;
  truncated: boolean;
}

export interface ChatMessage {
  id: string;
  role: Role;
  text: string;
  attachments?: Attachment[];
  status: Status;
  /** Model that answered, when the response reports it. */
  model?: string;
  mode?: Mode;
  error?: { kind: ErrorKind; message: string; traceId?: string };
  createdAt: number;
}

export interface Conversation {
  id: string;
  title: string;
  messages: ChatMessage[];
  updatedAt: number;
}

export interface ModelInfo {
  id: string;
  ownedBy?: string;
}

export type HostToWebview =
  | {
      type: 'state';
      conversation: Conversation;
      mode: Mode;
      selectedModel: string;
      models: ModelInfo[];
      modelsLoading: boolean;
      modelsError?: string;
      busy: boolean;
      hasKey: boolean;
      modelOverride: string;
      maxAttachmentKB: number;
    }
  | { type: 'models'; models: ModelInfo[]; loading: boolean; error?: string }
  | { type: 'message'; message: ChatMessage }
  /** Full text so far for a streaming message. Idempotent, so a missed one never corrupts the view. */
  | { type: 'stream'; id: string; text: string }
  | { type: 'busy'; busy: boolean }
  | { type: 'hasKey'; hasKey: boolean }
  | { type: 'attached'; attachment: Attachment }
  | { type: 'attachError'; message: string }
  | { type: 'restoreDraft'; text: string; attachments: Attachment[] }
  | { type: 'focusComposer' };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'send'; text: string; mode: Mode; attachments: Attachment[] }
  | { type: 'stop' }
  | { type: 'retry'; mode: Mode }
  | { type: 'attach' }
  | { type: 'setMode'; mode: Mode }
  | { type: 'setModel'; model: string }
  | { type: 'refreshModels' }
  | { type: 'copy'; text: string }
  | { type: 'insert'; text: string }
  | { type: 'openLink'; url: string }
  | { type: 'setKey' };
