# Context Monitor for Antigravity

A lightweight, read-only Antigravity sidecar plugin that gives you a calm, plain-English view of **chat space**, **fast-memory warmth**, **why sudden changes happened**, and **learned auto-compaction warnings** in real time for whichever conversation you are currently viewing.

<p align="center">
  <img src="assets/screenshot-dark.png" alt="Context Monitor side pane — Dark Theme" width="340" />
  &nbsp;&nbsp;
  <img src="assets/screenshot-light.png" alt="Context Monitor side pane — Light Theme" width="340" />
</p>

## Features

- **Unified calm summary (`Chat space` & `Fast memory`):** leads with plain-English fullness tiers (`Plenty of room`, `Past halfway`, `Getting full`, `Getting close to compact`, `Nearly full`, `Over window`), an effective-window progress bar aligned with Antigravity's `512k` Gemini ceiling (with clean `>100%` overshoot display when a single step vaults past the window), remaining headroom and estimated replies left, plus model-family fast-memory warmth (live 5-minute countdown for Claude, 5-minute warm / 30-minute cooling for Gemini, 5-minute warm / 10-minute cooling for OpenAI, 5-minute warm for other models, Turn 1 `First reply` state, reuse summary, and compact session output, media, and helper totals).
- **Early `75%` auto-compaction heads-up & learned chart guides:** a fast, capped, strictly read-only startup scan (scaled for Antigravity's unlimited local history) plus live session tracking learns each model's observed auto-compaction mark as the median pre-compaction context size across genuine automatic compactions — pooling thinking-effort variants (e.g. `high` / `xhigh` / `medium`) while excluding manual `/compact`, cross-model switches, and browser checkpoints without guessing unpublished thresholds. Renders an always-on amber **Getting heavy** guide (`70%` window starter capped at `360k` -> `75%` of observed auto-compact), a conditional coral/red **Auto-compact (observed)** guide, and a calm early heads-up banner with `/compact` vs. fresh-chat guidance once learned models reach `75%`.
- **Conditional `"Why it changed"` notes:** shows a single quiet explanation only on unusual turns — immediate post-`CHECKPOINT` compaction confirmation before the next reply arrives, manual `/compact` vs. automatic compaction, warm vs. cold mid-chat model switches (including Orchestrator handoffs), fast-memory cooldown pauses, or large media, parallel-batch, tool-output, or prompt jumps — and stays hidden during steady turns.
- **Honest readings & steady live updates:** distinguishes unreadable conversation logs from brand-new empty chats, attributes parallel actions honestly when multiple distinct tools return together, aggregates nested subagents and swarm workers (`invoke_subagent`, `manage_subagents`, `.system_generated` helpers) without double-counting, and keeps keyboard focus and open hover popovers steady in place across live polls.
- **`How the chat grew` chart & collapsible `Recent replies`:** stacked `Reused` vs. `New` token bars with click-to-jump step highlights, `Hide`/`Show` and `Show all` toggles, plain-English deltas, model-switch and compaction badges, and viewport-clamped hover/focus tooltips.
- **In-app release checker & one-click updater:** checks GitHub Releases (`RazvanBugoi/antigravity-context-monitor`) in the background every 12 hours using conditional `ETag` requests — transcripts never leave your machine. When a newer stable release ships, a compact **Update** pill appears beside **Live**; one click downloads `context-monitor.zip`, verifies its `context-monitor.zip.sha256` checksum and archive safety in pure Node.js, applies the update atomically with rollback protection, and restarts the sidecar (or shows an OS-tailored copyable command for dirty Git checkouts or read-only folders). Set `CONTEXT_MONITOR_DISABLE_UPDATE_CHECK=1` to opt out of release checks completely.
- **Responsive WCAG AA themes, zero dependencies & local transcripts:** container queries adapt cleanly down to narrow sidebars (`<330px`, `330–419px`, `420px+`) with automatic light/dark theme sync and `prefers-reduced-motion` support. Pure Node.js ESM + plain HTML/CSS/JS with incremental byte-offset reads (`O(new bytes)`) and zero external dependencies — reading only local `transcript.jsonl` files under `~/.gemini/*/brain/` and querying conversation titles via `agentapi`. Only public release metadata and verified GitHub Release assets for this repository are ever fetched (opt-out via `CONTEXT_MONITOR_DISABLE_UPDATE_CHECK=1`).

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

### In-app one-click update (recommended)

When a newer stable GitHub Release is available, a compact **Update** pill appears next to **Live** in the top bar:

1. Click **Update** to inspect the version change (`vX.Y.Z → vA.B.C`) and release summary.
2. Click **Update to vA.B.C** to download the official `context-monitor.zip`, verify its SHA-256 checksum (`context-monitor.zip.sha256`), apply the files safely in place (or run `git pull --ff-only` on a clean `main` Git checkout), and automatically reload the pane.
3. Click **Not now** to hide the pill until a higher release ships. If your folder is a dirty/non-`main` Git checkout or read-only, the popover never writes files and gives you a copyable command for your OS instead.

> **Privacy & opt-out:** Conversation transcripts stay 100% local and are never sent over the network. The background checker only contacts GitHub Releases for `RazvanBugoi/antigravity-context-monitor` every 12 hours and fails silently when offline. To disable release checks entirely, set `CONTEXT_MONITOR_DISABLE_UPDATE_CHECK=1` in your environment.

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

The plugin registers a single sidecar ([`sidecars/monitor/main.mjs`](sidecars/monitor/main.mjs), [`sidecars/monitor/service.mjs`](sidecars/monitor/service.mjs), [`sidecars/monitor/parser.mjs`](sidecars/monitor/parser.mjs), [`sidecars/monitor/compaction-learner.mjs`](sidecars/monitor/compaction-learner.mjs), [`sidecars/monitor/updater.mjs`](sidecars/monitor/updater.mjs), and [`sidecars/monitor/updater-ui.js`](sidecars/monitor/updater-ui.js)) exposed in Antigravity's auxiliary side pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`). Whenever you switch conversations, the UI polls `/api/context` with an ETag keyed on the transcript file's `mtime`, size, inode, helper transcripts, learned compaction-guide state, and release-updater state, using incremental byte-offset reads so idle polling is near-zero overhead.

## License

[MIT](LICENSE)
