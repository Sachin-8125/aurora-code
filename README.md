# Aurora Code

A lightweight VS Code sidebar chat extension for [Arena](https://api.preview.arena.ai/v1) and OpenAI-compatible AI endpoints, with one-click file and editor selection attachments.

## Features

- **Streaming Sidebar Chat**: Real-time SSE streaming responses rendered in Markdown inside the Activity Bar sidebar (`Arena` container → `Chat` view), with stop and retry support.
- **Model Picker & Routing Modes**: Fetch available models from `/models` and choose a specific model in the sidebar, or fall back to Arena routing modes (`auto`, `max`, `fast`, `cheap`).
- **One-Click Code Attachments**: Attach the active editor selection, the current file, or any workspace text file (via the paperclip button, editor context menu, or Explorer context menu), up to 8 attachments per message with automatic line-boundary truncation.
- **Code Actions**: Copy full responses, copy individual fenced code blocks, or insert code blocks directly at your active editor cursor/selection.
- **Persistent Chat History**: Automatically saves up to 30 conversations (up to 200 messages each) in VS Code global state, with quick switching and deletion.
- **Secure Key Storage & Status Bar**: Stores your API key in VS Code's `SecretStorage` and shows active model/mode, streaming status, and error indicators in the status bar.

## Requirements

- **VS Code** `1.146.0` or newer.
- An **Arena API key** (or a key for an OpenAI-compatible endpoint configured via `auroraCode.baseUrl`).

## Getting Started

1. Open the **Aurora Code** (`Arena`) view from the VS Code Activity Bar (or click the **Arena** item in the status bar).
2. Click **Set API key** in the sidebar banner—or run **Aurora Code: Set API Key** from the Command Palette—and paste your key.
3. Choose a specific model from the model dropdown (click the refresh icon to reload `/models`), or leave it on **Routing mode** and select `auto`, `max`, `fast`, or `cheap`.
4. Attach code with the paperclip icon or right-click in an editor/Explorer and choose **Attach Selection to Chat** or **Attach File to Chat**.
5. Press `Enter` to send (`Shift+Enter` for a newline).

## Commands

All commands are available from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):

| Command | Title | Description |
| --- | --- | --- |
| `auroraCode.setApiKey` | **Aurora Code: Set API Key** | Store your API key in VS Code SecretStorage. |
| `auroraCode.clearApiKey` | **Aurora Code: Remove API Key** | Delete the stored API key. |
| `auroraCode.newChat` | **Aurora Code: New Chat** | Start a new conversation (also in the view title bar). |
| `auroraCode.history` | **Aurora Code: Chat History** | Switch between saved conversations (also in the view title bar). |
| `auroraCode.deleteChat` | **Aurora Code: Delete Chat…** | Delete a saved conversation. |
| `auroraCode.attachSelection` | **Aurora Code: Attach Selection to Chat** | Attach the active editor selection (also in the editor context menu). |
| `auroraCode.attachFile` | **Aurora Code: Attach File to Chat** | Attach the active editor file or selected Explorer file (also in editor/Explorer context menus). |
| `auroraCode.openLog` | **Aurora Code: Show Log** | Open the `Aurora Code` output channel for request and error logs. |

## Settings

Configure Aurora Code in VS Code Settings (`auroraCode.*`):

| Setting | Default | Description |
| --- | --- | --- |
| `auroraCode.baseUrl` | `"https://api.preview.arena.ai/v1"` | Base URL of the Arena API (OpenAI-compatible `/chat/completions` and `/models` endpoints). |
| `auroraCode.defaultMode` | `"auto"` | Default routing mode (`"auto"`, `"max"`, `"fast"`, or `"cheap"`) until changed in the sidebar. |
| `auroraCode.model` | `""` | Force one specific model name instead of the sidebar selector or routing mode. Leave empty to use the sidebar controls. |
| `auroraCode.systemPrompt` | `"You are a concise coding assistant working inside VS Code. Reply in Markdown and put code in fenced blocks with a language tag."` | System prompt sent with every chat request. |
| `auroraCode.maxAttachmentKB` | `64` | Maximum size per attachment in KB (`1`–`512`). Larger files are cut at a line boundary and marked as truncated; files over 2 MB or binary files are rejected. |
| `auroraCode.maxContextChars` | `120000` | Maximum character budget for conversation history per request (minimum `4000`). Oldest messages are dropped first. |

## Development

### Scripts

```bash
npm install
npm run typecheck   # Typecheck extension host (src/) and webview (webview/)
npm run build       # Bundle dist/extension.js and dist/webview.js with esbuild
npm run watch       # Rebuild in watch mode with sourcemaps
npm run package     # Typecheck, build, and package a .vsix with vsce
```

### Project Structure

```text
├── build.mjs               # esbuild configuration for extension host and webview
├── media/
│   ├── icon.svg            # Activity bar icon
│   └── webview.css         # Sidebar webview styles
├── src/
│   ├── extension.ts        # Activation, status bar item, and command registration
│   ├── sidebarProvider.ts  # WebviewViewProvider, settings, messaging, and actions
│   ├── arenaClient.ts      # Streaming /chat/completions and /models HTTP client
│   ├── attachments.ts      # Editor/file attachment reading, truncation, and sanitization
│   ├── chatStore.ts        # GlobalState conversation persistence
│   └── protocol.ts         # Shared host ↔ webview message types
└── webview/
    ├── main.ts             # Sidebar UI, draft persistence, and event handling
    └── markdown.ts         # Markdown and fenced code block renderer
```
