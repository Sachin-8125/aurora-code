export type ApiRole = "system" | "user" | "assistant";

export interface ApiMessage {
  role: ApiRole;
  content: string;
}

export type ArenaErrorKind =
  | "auth"
  | "rate"
  | "context"
  | "request"
  | "provider"
  | "network";

export class ArenaError extends Error {
  constructor(
    readonly kind: ArenaErrorKind,
    message: string,
    readonly detail: {
      status?: number;
      retryAfterSec?: number;
      traceId?: string;
      rateDimension?: string;
    } = {},
  ) {
    super(message);
    this.name = "ArenaError";
  }
  get status() {
    return this.detail.status;
  }
  get retryAfterSec() {
    return this.detail.retryAfterSec;
  }
  get traceId() {
    return this.detail.traceId;
  }
  get rateDimension() {
    return this.detail.rateDimension;
  }
}

export interface StreamParams {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: ApiMessage[];
  signal: AbortSignal;
  onDelta: (text: string) => void;
  log?: (line: string) => void;
}

export interface StreamResult {
  model?: string;
  finishReason?: string;
  traceId?: string;
}

export interface ArenaModel {
  id: string;
  ownedBy?: string;
}

export interface FetchModelsParams {
  baseUrl: string;
  apiKey: string;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

const abortError = () =>
  Object.assign(new Error("Aborted"), { name: "AbortError" });

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, Math.ceil(secs));
  const at = Date.parse(value);
  return Number.isNaN(at)
    ? undefined
    : Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

async function toError(res: Response): Promise<ArenaError> {
  const detail = {
    status: res.status,
    traceId: res.headers.get("x-arena-trace-id") ?? undefined,
    retryAfterSec: parseRetryAfter(res.headers.get("retry-after")),
    rateDimension: res.headers.get("x-arena-rate-limit-dimension") ?? undefined,
  };
  let message = res.statusText || `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { error?: { message?: string } };
    if (body?.error?.message) message = body.error.message;
  } catch {
    /* the body was not JSON; keep the status text */
  }

  if (res.status === 401 || res.status === 403)
    return new ArenaError("auth", message, detail);
  if (res.status === 429) return new ArenaError("rate", message, detail);
  if (res.status === 400) {
    const tooLong =
      /context|too long|too many tokens|token limit|maximum (context )?length/i.test(
        message,
      );
    return new ArenaError(tooLong ? "context" : "request", message, detail);
  }
  if (res.status >= 500) return new ArenaError("provider", message, detail);
  return new ArenaError("request", message, detail);
}

function networkUnreachableError(url: string): ArenaError {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    /* keep the raw url */
  }
  return new ArenaError(
    "network",
    `Could not reach ${host}. Check your connection and the auroraCode.baseUrl setting.`,
  );
}

async function streamOnce(p: StreamParams): Promise<StreamResult> {
  const url = `${p.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        Authorization: `Bearer ${p.apiKey}`,
      },
      body: JSON.stringify({
        model: p.model,
        messages: p.messages,
        stream: true,
      }),
      signal: p.signal,
    });
  } catch (err) {
    if (p.signal.aborted) throw err;
    throw networkUnreachableError(url);
  }

  const traceId = res.headers.get("x-arena-trace-id") ?? undefined;
  p.log?.(
    `POST /chat/completions model=${p.model} -> ${res.status} trace=${traceId ?? "-"}`,
  );
  if (!res.ok) throw await toError(res);
  if (!res.body)
    throw new ArenaError("provider", "Arena returned an empty response.", {
      status: res.status,
      traceId,
    });

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let model: string | undefined;
  let finishReason: string | undefined;

  // Returns true once the stream's [DONE] marker arrives.
  const handleData = (data: string): boolean => {
    if (data === "[DONE]") return true;
    let json: any;
    try {
      json = JSON.parse(data);
    } catch {
      return false;
    }
    if (json?.error) {
      throw new ArenaError(
        "provider",
        json.error.message ?? "The stream reported an error.",
        { traceId },
      );
    }
    if (typeof json?.model === "string") model = json.model;
    const choice = json?.choices?.[0];
    const piece = choice?.delta?.content;
    if (typeof piece === "string" && piece) p.onDelta(piece);
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    return false;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.startsWith("data:") && handleData(line.slice(5).trim())) {
          return { model, finishReason, traceId };
        }
      }
    }
    const rest = buffer.trim();
    if (rest.startsWith("data:")) handleData(rest.slice(5).trim());
    return { model, finishReason, traceId };
  } catch (err) {
    if (p.signal.aborted || err instanceof ArenaError) throw err;
    throw new ArenaError(
      "network",
      "The connection dropped while the answer was streaming.",
      { traceId },
    );
  } finally {
    reader.cancel().catch(() => {
      /* already closed */
    });
  }
}

function retryDelayMs(err: ArenaError): number | undefined {
  switch (err.kind) {
    case "network":
      return 800;
    case "provider":
      return [500, 502, 503].includes(err.status ?? 0) ? 800 : undefined;
    case "rate":
      return err.retryAfterSec !== undefined && err.retryAfterSec <= 5
        ? err.retryAfterSec * 1000 + 200
        : undefined;
    default:
      return undefined;
  }
}

export async function streamChat(p: StreamParams): Promise<StreamResult> {
  let receivedText = false;
  const wrapped: StreamParams = {
    ...p,
    onDelta: (t) => {
      receivedText = true;
      p.onDelta(t);
    },
  };
  try {
    return await streamOnce(wrapped);
  } catch (err) {
    if (!(err instanceof ArenaError) || receivedText || p.signal.aborted)
      throw err;
    const wait = retryDelayMs(err);
    if (wait === undefined) throw err;
    p.log?.(
      `retrying once in ${wait}ms after ${err.kind} error (${err.status ?? "no status"})`,
    );
    await sleep(wait, p.signal);
    return streamOnce(wrapped);
  }
}

/** Fetches available models from the OpenAI-compatible `/models` endpoint. */
export async function fetchModels(
  p: FetchModelsParams,
): Promise<ArenaModel[]> {
  const url = `${p.baseUrl.replace(/\/+$/, "")}/models`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${p.apiKey}`,
      },
      signal: p.signal,
    });
  } catch (err) {
    if (p.signal?.aborted) throw err;
    throw networkUnreachableError(url);
  }

  const traceId = res.headers.get("x-arena-trace-id") ?? undefined;
  p.log?.(`GET /models -> ${res.status} trace=${traceId ?? "-"}`);
  if (!res.ok) throw await toError(res);

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ArenaError("provider", "Arena returned invalid JSON for /models.", {
      status: res.status,
      traceId,
    });
  }

  const rawList = Array.isArray(body)
    ? body
    : body && typeof body === "object"
      ? Array.isArray((body as { data?: unknown }).data)
        ? (body as { data: unknown[] }).data
        : Array.isArray((body as { models?: unknown }).models)
          ? (body as { models: unknown[] }).models
          : []
      : [];

  const byId = new Map<string, ArenaModel>();
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; owned_by?: unknown };
    if (typeof rec.id !== "string") continue;
    const id = rec.id.trim();
    if (!id || byId.has(id)) continue;
    byId.set(id, {
      id,
      ownedBy: typeof rec.owned_by === "string" && rec.owned_by ? rec.owned_by : undefined,
    });
  }

  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}