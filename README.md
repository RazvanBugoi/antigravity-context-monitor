# Context Monitor for Antigravity

A lightweight, read-only Antigravity sidecar plugin that tracks **context window utilization** and **prompt-cache hit rates** in real time for whichever conversation you are currently viewing.

<p align="center">
  <img src="assets/screenshot-dark.png" alt="Context Monitor side pane — Dark Theme" width="340" />
  &nbsp;&nbsp;
  <img src="assets/screenshot-light.png" alt="Context Monitor side pane — Light Theme" width="340" />
</p>

## Features

- **Active context meter:** live token count, context window fill percentage, step-to-step token delta, and automatic compaction detection.
- **Prompt-cache hit tracking:** last-step and cumulative session cache hit percentages, warm-cache average (excluding the cold first turn), inline green/blue `cached` vs. `fresh` swatches, and interactive hover/focus popovers on split bars.
- **Cache freshness timer:** tracks elapsed time since the last model response (5-minute TTL countdown for Claude models; hot/warm/cold freshness window for Gemini implicit caching), plus session output and media counts.
- **Scaled trend chart & rich tooltips:** stacked cached vs. fresh (uncached) token bar chart with nice-step Y-axis ticks, dashed gridlines, step range, and instant viewport-clamped hover/focus tooltips showing exact token counts, step delta, tools, returns, and media.
- **Readable step log & tool/media signals:** per-step token breakdown, cache hit % badge with explanatory tooltip, and wrapping chips for tool calls, incoming tool returns, and multimodal media attachments parsed from local `transcript.jsonl` records.
- **Responsive side-pane layout & theme sync:** container queries adapt cleanly down to narrow sidebars (`<330px`) with automatic light/dark theme sync and AA-compliant contrast.
- **Zero dependencies & 100% local:** pure Node.js ESM (`main.mjs`) + plain HTML/CSS/JS. Makes no external network calls — it only reads local `transcript.jsonl` files under `~/.gemini/*/brain/` and queries conversation titles via `agentapi`.

## Requirements

- **Google Antigravity** (with sidecar plugin support)
- **Node.js 18+** available on `PATH` (no `npm install` required)

## Installation

### Option 1: Download the ZIP (no Git required)

1. Download `context-monitor.zip` from the [latest release](https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest).
2. Unzip it into your global Antigravity plugins folder so that `plugin.json` is at `.../plugins/context-monitor/plugin.json`:
   - **macOS / Linux:**
     ```bash
     mkdir -p ~/.gemini/config/plugins
     unzip context-monitor.zip -d ~/.gemini/config/plugins/
     ```
   - **Windows (PowerShell):**
     ```powershell
     New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins"
     Expand-Archive -Path .\context-monitor.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins\"
     ```

### Option 2: Clone with Git

- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins
  git clone https://github.com/RazvanBugoi/antigravity-context-monitor.git ~/.gemini/config/plugins/context-monitor
  ```
- **Windows (PowerShell):**
  ```powershell
  New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins"
  git clone https://github.com/RazvanBugoi/antigravity-context-monitor.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
  ```

### Option 3: Project-only install (workspace scoped)

If you only want Context Monitor active in a single repository, clone or unzip it into:

```text
<your-repo>/.agents/plugins/context-monitor/
```

## Updating

### If you installed with Git

Pull the latest changes directly inside the plugin folder:

- **macOS / Linux:**
  ```bash
  git -C ~/.gemini/config/plugins/context-monitor pull
  ```
- **Windows (PowerShell):**
  ```powershell
  git -C "$env:USERPROFILE\.gemini\config\plugins\context-monitor" pull
  ```

*(For a project-only install, run `git -C <your-repo>/.agents/plugins/context-monitor pull` instead.)*

### If you installed from the ZIP

1. Download the latest `context-monitor.zip` from the [latest release](https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest).
2. Unzip it into your plugins folder, overwriting the existing `context-monitor` directory:
   - **macOS / Linux:**
     ```bash
     unzip -o context-monitor.zip -d ~/.gemini/config/plugins/
     ```
   - **Windows (PowerShell):**
     ```powershell
     Expand-Archive -Force -Path .\context-monitor.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins\"
     ```

*(For a project-only install, extract to `<your-repo>/.agents/plugins/` instead.)*

### Applying the update

- If Antigravity is already open, **reload or restart Antigravity** (or toggle **Context Monitor** off and back on in **Customizations / Plugins**) so the sidecar restarts with the updated files.
- Your enabled/disabled preference is stored in `~/.gemini/config/config.json`, so updating preserves your setting.
- Confirm the installed version at any time with `agy plugin list`.

## Activation & Verification

1. Antigravity discovers plugins in `~/.gemini/config/plugins/` automatically. If Antigravity is already open, reload or restart it if the **Context** tab doesn't appear in the side pane right away.
2. You can verify the install at any time with the Antigravity CLI:
   ```bash
   agy plugin validate --strict ~/.gemini/config/plugins/context-monitor
   ```
3. You can enable or disable **Context Monitor** from Antigravity's **Customizations / Plugins** page without deleting the folder.

## How It Works

The plugin registers a single read-only sidecar ([`sidecars/monitor/main.mjs`](sidecars/monitor/main.mjs)) exposed in Antigravity's auxiliary side pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`). Whenever you switch conversations, the UI polls `/api/context` with an ETag keyed on the transcript file's `mtime`, size, and inode so idle polling is near-zero overhead.

## License

[MIT](LICENSE)
