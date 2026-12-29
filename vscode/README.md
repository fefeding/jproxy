# jProxy for VS Code

[English](./README.md) | [中文](./README.zh-CN.md)

jProxy is a local network debugger built into your editor. Capture HTTP, HTTPS and WebSocket traffic, rewrite requests and responses, and mock APIs without leaving VS Code.

![jProxy dashboard](https://raw.githubusercontent.com/fefeding/jproxy/main/vscode/media/dashboard.png)

No separate jProxy installation is required. The proxy, console and rule engine run inside the extension.

## Install

- Open the Extensions view (`Cmd/Ctrl+Shift+X`), search for **jProxy**, and install `fefeding.vscode-jproxy`.
- Or install a `.vsix` from the [GitHub Releases](https://github.com/fefeding/jproxy/releases) page:

```bash
code --install-extension vscode-jproxy-<version>.vsix
```

Requires VS Code 1.75+ or a compatible editor.

## Quick start

1. Open the Command Palette (`Cmd/Ctrl+Shift+P`) and run **jProxy: Start Proxy**.
2. Set your browser or system proxy to `http://127.0.0.1:9981` for both HTTP and HTTPS.
3. Browse as usual. Requests appear in the captures list of the jProxy dashboard.
4. Run **jProxy: Show Dashboard** (or click the jProxy status bar item) to inspect captures, edit rules and check validation results.
5. To inspect decrypted HTTPS traffic, run **jProxy: Show CA Install Instructions**, trust the CA, then restart the proxy.

The status bar item shows whether the proxy is running and opens the dashboard when clicked.

## What you can do

- Inspect request URLs, headers, bodies and responses in one place.
- Match traffic by exact host, wildcard, path or regular expression.
- Rewrite response headers and bodies, or serve local mock data.
- Validate rules while typing; changes take effect after you save the rules file.
- Browse the full operator reference from the **Docs** tab in the dashboard.
- Switch between English and 中文, and between light and dark themes, from the dashboard header.

## Commands

| Command | Description |
| --- | --- |
| `jProxy: Start Proxy` | Start the local proxy and console |
| `jProxy: Stop Proxy` | Stop the running proxy |
| `jProxy: Restart Proxy` | Stop and start again, reloading the current rules |
| `jProxy: Show Dashboard` | Open the rule editor and capture table |
| `jProxy: Open Rules File` | Edit `.jproxy/rules.txt` in your workspace |
| `jProxy: Show CA Install Instructions` | Generate the local CA and show how to trust it |
| `jProxy: Send Capture Analysis to AI Chat` | Generate a redacted traffic analysis and inject it into the AI chat |
| `jProxy: Export Captures as HAR` | Export a redacted or full HAR file |
| `jProxy: Copy MCP Configuration` | Copy `mcp.json` so AI tools can call jProxy directly |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `jproxy.proxyPort` | `9981` | Shared port for the forward proxy and the browser console |
| `jproxy.mitm` | `true` | Decrypt HTTPS traffic using the jProxy CA |
| `jproxy.rulesFile` | empty | Custom rules file path; empty uses `.jproxy/rules.txt` in the workspace, or `~/.jproxy/rules.txt` when no folder is open |

If port `9981` is occupied by another process, the extension uses the same deterministic fallback sequence as the CLI (default `9981~10080`) to find a free port, so multiple editor windows and the CLI converge on one port. The status bar shows the actual port — point your system/browser proxy to it, or set `jproxy.proxyPort` to pick a fixed port.

## Rules

Rules use one line per match:

```text
pattern  operator://value  operator://value
```

Examples:

```text
# Add a response header for one host
api.example.com  resHeaders://{"x-mock":"true"}

# Return a mock JSON body for a wildcard path
api.example.com/api/*  resBody://{"ok":true}
```

Use `#` for comments, `!` to disable a rule, `@name` for groups and `/regexp/flags` for regular-expression patterns. The **Operators** and **Values** tabs in the dashboard show the complete syntax and helpers.

## HTTPS and the CA

jProxy can only show decrypted HTTPS request and response bodies after its local root certificate is trusted.

1. Run **jProxy: Show CA Install Instructions**.
2. Follow the instructions printed in the **jProxy CA** output channel.
3. Restart the proxy and reload any browser that was already open.

The certificate is generated locally under `~/.jproxy/ca`. If you only need plain HTTP capture, set `jproxy.mitm` to `false`.

## Troubleshooting

- **No captures appear:** make sure the proxy is running and your system or browser proxy points to `127.0.0.1:9981`.
- **HTTPS sites show certificate errors:** trust the jProxy CA and restart the browser.
- **The port is in use:** a free port is selected automatically (shown in the status bar); point your system proxy to it, or set `jproxy.proxyPort` for a fixed port.
- **Rules do not take effect:** save the rules file. The dashboard shows validation issues before you save.

## AI integration

- **jProxy: Send Capture Analysis to AI Chat** injects a redacted summary (hosts, duplicates, slow requests, rule matches, security notes) into CodeBuddy / Cursor / VS Code chat.
- **jProxy: Copy MCP Configuration** copies an `mcp.json` entry so AI assistants can call `jproxy_status`, `jproxy_analyze`, `jproxy_capture_detail`, `jproxy_export_har`, `jproxy_rules_*` and more without reading source code. See `API.md` in the repository root.

## Privacy

Traffic is handled locally by the extension. Captures stay in your editor session, and the CA files are stored on your machine. AI-facing analysis and exports redact cookies, tokens and tickets by default.
