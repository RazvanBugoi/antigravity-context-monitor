# Context Monitor for Antigravity

A lightweight, read-only Antigravity sidecar plugin that tracks **context window utilization** and **prompt-cache hit rates** in real time for whichever conversation you are currently viewing.

<p align="center">
  <img src="assets/screenshot-dark.png" alt="Context Monitor side pane — Dark Theme" width="340" />
  &nbsp;&nbsp;
  <img src="assets/screenshot-light.png" alt="Context Monitor side pane — Light Theme" width="340" />
</p>

## Features

- **Active context meter & headroom:** live token count, context window fill percentage, remaining tokens and estimated steps left, step-to-step token delta, and automatic compaction detection (with inferred-window note).
- **Prompt-cache hit tracking:** last-step and cumulative session cache hit percentages, warm-cache average (excluding the cold first turn), inline green/blue `cached` vs. `fresh` swatches, and interactive hover/focus popovers on split bars.
- **Model-aware cache freshness timer:** tracks elapsed time since the last model response (5-minute TTL countdown for Claude models, hot/warm/cold freshness window for Gemini implicit caching, and OpenAI / generic fallbacks), plus session output, media, and aggregated subagent token counts (`invoke_subagent`).
- **Interactive trend chart & rich tooltips:** stacked cached vs. fresh (uncached) token bar chart with nice-step Y-axis ticks, dashed gridlines, compaction & model-switch bar markers, click-to-jump step linking, and instant viewport-clamped tooltips showing exact token counts, model used, step delta, tools, returns, heavy payloads, and media.
- **Readable step log & spike attribution:** accurate step counters with a **Show all** toggle, color-coded `Step Δ` spikes, mid-conversation model-switch badges, heaviest incoming tool-return payload sizes (e.g. `read_file 45 KB`), and wrapping chips for tools, returns, and media parsed from local `transcript.jsonl` records.
- **Responsive side-pane layout & theme sync:** container queries adapt cleanly down to narrow sidebars (`<330px`) with automatic light/dark theme sync, clickable conversation ID copy, and AA-compliant contrast.
- **Zero dependencies, fast incremental reads & 100% local:** pure Node.js ESM + plain HTML/CSS/JS with incremental byte-offset parsing (`O(new bytes)` on long sessions). Makes no external network calls — it only reads local `transcript.jsonl` files under `~/.gemini/*/brain/` and queries conversation titles via `agentapi`.

## Requirements

- **Google Antigravity** (with sidecar plugin support)
- **Node.js 18+** available on `PATH` (no `npm install` required)

## Installation

*(Tip: for the fastest install or upgrade without Git, see the [one-line command](#option-1-one-line-install--update-no-git-required) below.)*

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

### Option 1: One-line install / update (no Git required)

Downloads the latest `context-monitor.zip` release and extracts it into `~/.gemini/config/plugins/` (also works for a fresh install):

- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins && curl -fsSL -L https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest/download/context-monitor.zip -o /tmp/cm.zip && unzip -o /tmp/cm.zip -d ~/.gemini/config/plugins/ && rm -f /tmp/cm.zip
  ```
- **Windows (PowerShell):**
  ```powershell
  $p = "$env:USERPROFILE\.gemini\config\plugins"; New-Item -ItemType Directory -Force -Path $p | Out-Null; $z = "$env:TEMP\cm.zip"; Invoke-WebRequest -Uri "https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest/download/context-monitor.zip" -OutFile $z; Expand-Archive -Force -Path $z -DestinationPath $p; Remove-Item $z
  ```

### Option 2: If you installed with Git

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

### Option 3: If you installed from the ZIP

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

The plugin registers a single read-only sidecar ([`sidecars/monitor/main.mjs`](sidecars/monitor/main.mjs) + [`sidecars/monitor/parser.mjs`](sidecars/monitor/parser.mjs)) exposed in Antigravity's auxiliary side pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`). Whenever you switch conversations, the UI polls `/api/context` with an ETag keyed on the transcript file's `mtime`, size, inode, and any subagent transcripts, using incremental byte-offset reads so idle polling is near-zero overhead.

## License

[MIT](LICENSE)
