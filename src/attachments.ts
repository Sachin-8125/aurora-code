import * as path from "path";
import { randomUUID } from "crypto";
import * as vscode from "vscode";
import type { Attachment } from "./protocol";

export class AttachError extends Error {}

const MAX_ATTACHMENTS = 8;
const MAX_READ_BYTES = 2 * 1024 * 1024;

export function capText(
  text: string,
  maxBytes: number,
): { content: string; truncated: boolean; bytes: number } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes)
    return { content: text, truncated: false, bytes: buf.length };
  let cut = buf
    .subarray(0, maxBytes)
    .toString("utf8")
    .replace(/\uFFFD+$/, "");
  const nl = cut.lastIndexOf("\n");
  if (nl > cut.length * 0.8) cut = cut.slice(0, nl);
  return {
    content: cut,
    truncated: true,
    bytes: Buffer.byteLength(cut, "utf8"),
  };
}

function make(
  kind: Attachment["kind"],
  label: string,
  language: string,
  text: string,
  maxKB: number,
): Attachment {
  const capped = capText(text, maxKB * 1024);
  return {
    id: randomUUID(),
    kind,
    label,
    language,
    content: capped.content,
    bytes: capped.bytes,
    truncated: capped.truncated,
  };
}

export function fromEditor(
  editor: vscode.TextEditor,
  kind: "selection" | "file",
  maxKB: number,
): Attachment {
  const doc = editor.document;
  const name = doc.isUntitled
    ? "Untitled"
    : vscode.workspace.asRelativePath(doc.uri, false);
  if (kind === "selection") {
    const sel = editor.selection;
    if (sel.isEmpty)
      throw new AttachError("Select some text in the editor first.");
    const start = sel.start.line + 1;
    const end =
      sel.end.character === 0 && sel.end.line > sel.start.line
        ? sel.end.line
        : sel.end.line + 1;
    const range = end > start ? `${start}-${end}` : `${start}`;
    return make(
      "selection",
      `${name}:${range}`,
      doc.languageId,
      doc.getText(sel),
      maxKB,
    );
  }
  return make("file", name, doc.languageId, doc.getText(), maxKB);
}

export async function fromUri(
  uri: vscode.Uri,
  maxKB: number,
): Promise<Attachment> {
  if (uri.scheme !== "file")
    throw new AttachError("Only files on disk can be attached.");
  const name = vscode.workspace.asRelativePath(uri, false);

  const open = vscode.workspace.textDocuments.find(
    (d) => d.uri.toString() === uri.toString(),
  );
  if (open) return make("file", name, open.languageId, open.getText(), maxKB);

  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.type & vscode.FileType.Directory)
    throw new AttachError("Folders cannot be attached. Pick a file.");
  if (stat.size > MAX_READ_BYTES)
    throw new AttachError(
      `${name} is larger than 2 MB. Open it and attach a selection instead.`,
    );
  const bytes = await vscode.workspace.fs.readFile(uri);
  if (bytes.subarray(0, 8000).includes(0))
    throw new AttachError(`${name} looks like a binary file.`);
  const language = path.extname(uri.fsPath).replace(".", "");
  return make(
    "file",
    name,
    language,
    new TextDecoder("utf-8").decode(bytes),
    maxKB,
  );
}

export function sanitize(raw: unknown, maxKB: number): Attachment[] {
  if (!Array.isArray(raw)) return [];
  const result: Attachment[] = [];
  for (const item of raw.slice(0, MAX_ATTACHMENTS)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.content !== "string" || typeof o.label !== "string") continue;
    const capped = capText(o.content, maxKB * 1024);
    result.push({
      id: typeof o.id === "string" ? o.id.slice(0, 64) : randomUUID(),
      kind: o.kind === "selection" ? "selection" : "file",
      label: o.label.slice(0, 200),
      language:
        typeof o.language === "string" && /^[\w.+#-]{0,30}$/.test(o.language)
          ? o.language
          : "",
      content: capped.content,
      bytes: capped.bytes,
      truncated: capped.truncated || o.truncated === true,
    });
  }
  return result;
}