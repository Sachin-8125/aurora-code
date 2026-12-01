import { MODES, type Attachment, type ChatMessage, type Conversation, type HostToWebview, type Mode, type ModelInfo, type WebviewToHost } from '../src/protocol';
import { renderMarkdown } from './markdown';

interface WebviewState {
  draft?: string;
  pending?: Attachment[];
}

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewToHost): void;
  getState(): WebviewState | undefined;
  setState(state: WebviewState): void;
};
const api = acquireVsCodeApi();

const ICON = {
  clip: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 7.6 8.1 12.7a3 3 0 0 1-4.2-4.2l5.4-5.4a2 2 0 0 1 2.8 2.8L6.7 11.3a1 1 0 0 1-1.4-1.4l4.9-4.9"/></svg>',
  send: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5"/></svg>',
  stop: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>',
  refresh: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7"/><path d="M13.5 2.5v2.8h-2.8"/></svg>',
};

const MODE_HINT: Record<Mode, string> = {
  auto: 'auto: Arena picks the best model for each request',
  max: 'max: Arena routing mode',
  fast: 'fast: Arena routing mode',
  cheap: 'cheap: Arena routing mode',
};

const state = {
  conv: null as Conversation | null,
  mode: 'auto' as Mode,
  selectedModel: '',
  models: [] as ModelInfo[],
  modelsLoading: false,
  modelsError: '',
  busy: false,
  hasKey: true,
  modelOverride: '',
  pending: [] as Attachment[],
};

const app = document.getElementById('app')!;
app.innerHTML = `
  <div class="shell">
    <main id="transcript" class="transcript"></main>
    <footer class="dock">
      <div id="banner" class="banner" hidden style="display: none"></div>
      <div id="chips" class="chips"></div>
      <div class="model-row">
        <select id="modelSelect" class="model-select" aria-label="Model"></select>
        <button id="refreshModels" type="button" class="icon-btn" title="Refresh models" aria-label="Refresh models">${ICON.refresh}</button>
      </div>
      <div id="modes" class="modes" role="radiogroup" aria-label="How Arena picks the model">
        <span class="thumb"></span>
        ${MODES.map((m) => `<button type="button" role="radio" data-mode="${m}" title="${MODE_HINT[m]}">${m}</button>`).join('')}
      </div>
      <div id="modeNote" class="note" hidden></div>
      <textarea id="input" rows="1" placeholder="Ask about your code" aria-label="Message"></textarea>
      <div class="row">
        <button id="attach" type="button" class="icon-btn" title="Attach a file or selection" aria-label="Attach a file or selection">${ICON.clip}</button>
        <button id="send" type="button" class="send" aria-label="Send message">${ICON.send}</button>
      </div>
    </footer>
  </div>`;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const transcript = $<HTMLElement>('transcript');
const banner = $<HTMLElement>('banner');
const chips = $<HTMLElement>('chips');
const modelSelect = $<HTMLSelectElement>('modelSelect');
const refreshModelsBtn = $<HTMLButtonElement>('refreshModels');
const modes = $<HTMLElement>('modes');
const modeNote = $<HTMLElement>('modeNote');
const input = $<HTMLTextAreaElement>('input');
const sendBtn = $<HTMLButtonElement>('send');
const attachBtn = $<HTMLButtonElement>('attach');

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null | false | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) { if (k === 'class') el.className = v; else el.setAttribute(k, v); }
  for (const kid of kids) if (kid) el.append(kid);
  return el;
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`);

// ---- transcript ---------------------------------------------------------------

const nearBottom = (): boolean => transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
const scrollToEnd = (): void => { transcript.scrollTop = transcript.scrollHeight; };

function emptyState(): HTMLElement {
  return h('div', { class: 'empty' },
    h('p', { class: 'empty-title' }, 'Ask about your code.'),
    h('p', { class: 'muted' }, 'Attach a file or selection with the paperclip. The control below the thread sets how Arena picks the model.'));
}

function userEl(m: ChatMessage): HTMLElement {
  const el = h('article', { class: 'msg user', 'data-id': m.id });
  if (m.attachments?.length) {
    el.append(h('div', { class: 'tags' }, ...m.attachments.map((a) =>
      h('span', { class: 'tag', title: a.truncated ? `${a.label} (truncated)` : a.label }, a.truncated ? `${a.label} (cut)` : a.label))));
  }
  if (m.text) el.append(h('p', { class: 'user-text' }, m.text));
  return el;
}

function noticeEl(m: ChatMessage, isLast: boolean): HTMLElement | null {
  if (m.status === 'cancelled') {
    return h('div', { class: 'notice neutral' }, h('span', {}, 'Stopped.'),
      isLast && h('button', { class: 'link-btn', 'data-act': 'retry' }, 'Retry'));
  }
  if (m.status !== 'error' || !m.error) return null;
  const e = m.error;
  const needsKey = e.kind === 'auth' || e.kind === 'nokey';
  return h('div', { class: `notice ${e.kind === 'rate' ? 'warn' : 'error'}`, role: 'alert' },
    h('span', {}, e.message),
    e.traceId && h('span', { class: 'trace' }, `Trace ${e.traceId}`),
    h('span', { class: 'notice-actions' },
      needsKey && h('button', { class: 'link-btn', 'data-act': 'set-key' }, 'Set API key'),
      !needsKey && isLast && h('button', { class: 'link-btn', 'data-act': 'retry' }, 'Retry')));
}

function assistantEl(m: ChatMessage, isLast: boolean): HTMLElement {
  const el = h('article', { class: 'msg assistant', 'data-id': m.id });
  const body = h('div', { class: 'body' });
  body.innerHTML = m.text ? renderMarkdown(m.text) : (m.status === 'streaming' ? '<p class="muted">Waiting for Arena…</p>' : '');
  el.append(body);
  if (m.status === 'done' && m.text) {
    el.append(h('div', { class: 'meta' },
      m.model && h('span', {}, `Answered by ${m.model}`),
      h('button', { class: 'link-btn', 'data-act': 'copy-answer' }, 'Copy answer')));
  }
  const notice = noticeEl(m, isLast);
  if (notice) el.append(notice);
  return el;
}

let streamFrame = 0;
const streamText = new Map<string, string>();

function cancelStreamFrame(): void {
  if (streamFrame) {
    cancelAnimationFrame(streamFrame);
    streamFrame = 0;
  }
  streamText.clear();
}

function renderTranscript(forceScroll = false): void {
  cancelStreamFrame();
  if (!state.conv) return;
  const stick = forceScroll || nearBottom();
  const msgs = state.conv.messages;
  if (msgs.length === 0) {
    transcript.replaceChildren(emptyState());
    return;
  }
  transcript.replaceChildren(...msgs.map((m, i) =>
    m.role === 'user' ? userEl(m) : assistantEl(m, i === msgs.length - 1)));
  if (stick) scrollToEnd();
}

function updateStream(id: string, text: string): void {
  const m = state.conv?.messages.find((x) => x.id === id);
  if (m) m.text = text;
  streamText.set(id, text);
  if (streamFrame) return;
  streamFrame = requestAnimationFrame(() => {
    streamFrame = 0;
    const stick = nearBottom();
    for (const [mid, t] of streamText) {
      const body = transcript.querySelector<HTMLElement>(`[data-id="${CSS.escape(mid)}"] .body`);
      if (body) body.innerHTML = renderMarkdown(t);
    }
    streamText.clear();
    if (stick) scrollToEnd();
  });
}

// ---- dock ---------------------------------------------------------------------

function renderModelSelect(): void {
  const active = state.modelOverride || state.selectedModel;
  const options: HTMLElement[] = [
    h(
      'option',
      { value: '' },
      state.modelsLoading && state.models.length === 0
        ? 'Routing mode (loading models…)'
        : 'Routing mode (use selector below)',
    ),
  ];

  const known = new Set(state.models.map((m) => m.id));
  if (active && !known.has(active)) {
    options.push(h('option', { value: active }, active));
  }
  for (const m of state.models) {
    options.push(
      h('option', { value: m.id }, m.ownedBy ? `${m.id} (${m.ownedBy})` : m.id),
    );
  }

  modelSelect.replaceChildren(...options);
  modelSelect.value = active;
  modelSelect.disabled = state.modelOverride !== '';
  modelSelect.title = state.modelOverride
    ? `Overridden by auroraCode.model setting: ${state.modelOverride}`
    : 'Pick a specific model or use routing mode';

  refreshModelsBtn.disabled =
    !state.hasKey || state.modelsLoading || state.modelOverride !== '';
  refreshModelsBtn.classList.toggle('spinning', state.modelsLoading);
  refreshModelsBtn.title = state.modelsLoading
    ? 'Loading models…'
    : 'Refresh models';
}

function renderModes(): void {
  const locked = state.modelOverride !== '' || state.selectedModel !== '';
  modes.setAttribute('aria-disabled', String(locked));
  modes.style.setProperty('--i', String(Math.max(0, MODES.indexOf(state.mode))));
  modes.querySelectorAll<HTMLButtonElement>('button[data-mode]').forEach((b) => {
    const on = b.dataset.mode === state.mode;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
    b.disabled = locked;
  });
  if (state.modelOverride !== '') {
    modeNote.hidden = false;
    modeNote.textContent = `Using the model set in settings: ${state.modelOverride}`;
  } else if (state.modelsError) {
    modeNote.hidden = false;
    modeNote.textContent = `Could not load models: ${state.modelsError}`;
  } else {
    modeNote.hidden = true;
    modeNote.textContent = '';
  }
}

function renderChips(): void {
  chips.replaceChildren(...state.pending.map((a) =>
    h('span', { class: 'chip', title: a.truncated ? `${a.label} (truncated to fit the size limit)` : a.label },
      h('span', { class: 'chip-label' }, a.label),
      h('span', { class: 'chip-size' }, a.truncated ? `${kb(a.bytes)}, cut` : kb(a.bytes)),
      h('button', { type: 'button', class: 'chip-x', 'data-remove': a.id, 'aria-label': `Remove ${a.label}` }, '×'))));
}

let bannerTimer = 0;
function renderBanner(message?: string): void {
  clearTimeout(bannerTimer);
  bannerTimer = 0;
  banner.replaceChildren();
  if (message) {
    banner.hidden = false;
    banner.style.display = '';
    banner.append(h('span', {}, message));
    return;
  }
  banner.hidden = state.hasKey;
  banner.style.display = state.hasKey ? 'none' : '';
  if (!state.hasKey) {
    banner.append(h('span', {}, 'Add your Arena API key to start.'),
      h('button', { type: 'button', class: 'link-btn', 'data-act': 'set-key' }, 'Set API key'));
  }
}

function renderSend(): void {
  sendBtn.innerHTML = state.busy ? ICON.stop : ICON.send;
  sendBtn.setAttribute('aria-label', state.busy ? 'Stop' : 'Send message');
  sendBtn.title = state.busy ? 'Stop' : 'Send (Enter)';
  sendBtn.classList.toggle('stop', state.busy);
  sendBtn.disabled = !state.busy && !input.value.trim() && state.pending.length === 0;
}

function autosize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

function renderDock(): void {
  renderModelSelect();
  renderModes();
  renderChips();
  renderBanner();
  renderSend();
}

function renderAll(forceScroll = false): void {
  renderTranscript(forceScroll);
  renderDock();
}

// ---- actions ------------------------------------------------------------------

function saveDraftState(): void {
  api.setState({ draft: input.value, pending: state.pending });
}

function mergeAttachments(older: readonly Attachment[], newer: readonly Attachment[]): Attachment[] {
  const byLabel = new Map<string, Attachment>();
  for (const item of older) byLabel.set(item.label, item);
  for (const item of newer) byLabel.set(item.label, item);
  return [...byLabel.values()];
}

function submit(): void {
  if (state.busy) return;
  const text = input.value.trim();
  if (!text && state.pending.length === 0) return;
  if (!state.hasKey) {
    renderBanner();
    banner.querySelector<HTMLButtonElement>('[data-act="set-key"]')?.focus();
    return;
  }
  api.postMessage({ type: 'send', text, mode: state.mode, attachments: state.pending });
  input.value = '';
  state.pending = [];
  saveDraftState();
  autosize();
  renderChips();
  renderSend();
}

sendBtn.addEventListener('click', () => (state.busy ? api.postMessage({ type: 'stop' }) : submit()));
attachBtn.addEventListener('click', () => api.postMessage({ type: 'attach' }));

input.addEventListener('input', () => {
  autosize();
  renderSend();
  saveDraftState();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});

modelSelect.addEventListener('change', () => {
  state.selectedModel = modelSelect.value;
  api.postMessage({ type: 'setModel', model: state.selectedModel });
  renderModes();
});
refreshModelsBtn.addEventListener('click', () => {
  if (!state.hasKey || state.modelsLoading || state.modelOverride !== '') return;
  api.postMessage({ type: 'refreshModels' });
});

modes.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-mode]');
  if (!b || b.disabled) return;
  state.mode = b.dataset.mode as Mode;
  api.postMessage({ type: 'setMode', mode: state.mode });
  renderModes();
});
modes.addEventListener('keydown', (e) => {
  if (state.modelOverride !== '' || state.selectedModel !== '') return;
  let next: Mode | undefined;
  const idx = MODES.indexOf(state.mode);
  switch (e.key) {
    case 'ArrowLeft':
    case 'ArrowUp':
      next = MODES[(idx - 1 + MODES.length) % MODES.length];
      break;
    case 'ArrowRight':
    case 'ArrowDown':
      next = MODES[(idx + 1) % MODES.length];
      break;
    case 'Home':
      next = MODES[0];
      break;
    case 'End':
      next = MODES[MODES.length - 1];
      break;
    default:
      return;
  }
  e.preventDefault();
  state.mode = next;
  api.postMessage({ type: 'setMode', mode: next });
  renderModes();
  modes.querySelector<HTMLButtonElement>(`button[data-mode="${next}"]`)?.focus();
});

chips.addEventListener('click', (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>('[data-remove]')?.dataset.remove;
  if (!id) return;
  state.pending = state.pending.filter((a) => a.id !== id);
  saveDraftState();
  renderChips();
  renderSend();
});

function onDelegatedClick(e: MouseEvent): void {
  const target = e.target as HTMLElement;
  const link = target.closest<HTMLElement>('a[data-url]');
  if (link?.dataset.url) { e.preventDefault(); api.postMessage({ type: 'openLink', url: link.dataset.url }); return; }
  const btn = target.closest<HTMLElement>('[data-act]');
  if (!btn) return;
  switch (btn.dataset.act) {
    case 'copy-code':
      api.postMessage({ type: 'copy', text: btn.closest('.code')?.querySelector('code')?.textContent ?? '' });
      break;
    case 'insert-code':
      api.postMessage({ type: 'insert', text: btn.closest('.code')?.querySelector('code')?.textContent ?? '' });
      break;
    case 'copy-answer': {
      const id = btn.closest<HTMLElement>('[data-id]')?.dataset.id;
      const m = state.conv?.messages.find((x) => x.id === id);
      if (m) api.postMessage({ type: 'copy', text: m.text });
      break;
    }
    case 'retry':
      api.postMessage({ type: 'retry', mode: state.mode });
      break;
    case 'set-key':
      api.postMessage({ type: 'setKey' });
      break;
  }
}
transcript.addEventListener('click', onDelegatedClick);
banner.addEventListener('click', onDelegatedClick);

// ---- host messages ------------------------------------------------------------

function flash(message: string): void {
  renderBanner(message);
  bannerTimer = window.setTimeout(() => renderBanner(), 4500);
}

function isHostMessage(v: unknown): v is HostToWebview {
  return typeof v === 'object' && v !== null && 'type' in v && typeof v.type === 'string';
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (!isHostMessage(event.data)) return;
  const msg = event.data;
  switch (msg.type) {
    case 'state': {
      const isNewConv = state.conv?.id !== msg.conversation.id;
      state.conv = msg.conversation;
      state.mode = msg.mode;
      state.selectedModel = msg.selectedModel;
      state.models = msg.models;
      state.modelsLoading = msg.modelsLoading;
      state.modelsError = msg.modelsError ?? '';
      state.busy = msg.busy;
      state.hasKey = msg.hasKey;
      state.modelOverride = msg.modelOverride;
      renderAll(isNewConv);
      break;
    }
    case 'models': {
      state.models = msg.models;
      state.modelsLoading = msg.loading;
      state.modelsError = msg.error ?? '';
      renderModelSelect();
      renderModes();
      break;
    }
    case 'message': {
      if (!state.conv) break;
      const i = state.conv.messages.findIndex((m) => m.id === msg.message.id);
      if (i >= 0) state.conv.messages[i] = msg.message; else state.conv.messages.push(msg.message);
      renderTranscript(msg.message.role === 'user');
      break;
    }
    case 'stream':
      updateStream(msg.id, msg.text);
      break;
    case 'busy':
      state.busy = msg.busy;
      renderSend();
      break;
    case 'hasKey':
      state.hasKey = msg.hasKey;
      renderModelSelect();
      renderBanner();
      break;
    case 'attached':
      state.pending = mergeAttachments(state.pending, [msg.attachment]);
      saveDraftState();
      renderChips();
      renderSend();
      input.focus();
      break;
    case 'attachError':
      flash(msg.message);
      break;
    case 'restoreDraft':
      input.value = input.value ? `${msg.text}\n${input.value}` : msg.text;
      state.pending = mergeAttachments(msg.attachments, state.pending);
      saveDraftState();
      autosize(); renderChips(); renderSend(); renderBanner();
      break;
    case 'focusComposer':
      input.focus();
      break;
  }
});

// Restore an unsent draft, then tell the host we are ready for state.
const saved = api.getState();
if (saved?.draft) { input.value = saved.draft; autosize(); }
if (Array.isArray(saved?.pending) && saved.pending.length > 0) state.pending = saved.pending;
renderDock();
api.postMessage({ type: 'ready' });
