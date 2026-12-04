<p align="center">
  <img src="assets/logo.svg" alt="Context Monitor logo" width="76" height="76" />
</p>

<h1 align="center">Context Monitor for Antigravity</h1>

<p align="center">
  A calm, read-only side pane for <strong>Google Antigravity</strong> that tracks <strong>chat space</strong>, <strong>fast-memory warmth</strong>, <strong>why sudden jumps happened</strong>, and <strong>learned auto-compaction warnings</strong> in real time — automatically following whichever conversation you have open.
</p>

<p align="center">
  <a href="https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest"><img src="https://img.shields.io/github/v/release/RazvanBugoi/antigravity-context-monitor?style=flat-square&color=4F8FF7&label=release" alt="Latest release" width="94" height="20" /></a>
  <a href="https://github.com/RazvanBugoi/antigravity-context-monitor/blob/main/LICENSE"><img src="https://img.shields.io/github/license/RazvanBugoi/antigravity-context-monitor?style=flat-square&color=34C759" alt="MIT License" width="78" height="20" /></a>
  <a href="#quick-install"><img src="https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square" alt="Node.js 18+" width="84" height="20" /></a>
  <a href="#how-it-works"><img src="https://img.shields.io/badge/dependencies-zero-4F8FF7?style=flat-square" alt="Zero dependencies" width="118" height="20" /></a>
  <a href="#privacy--opt-out"><img src="https://img.shields.io/badge/transcripts-100%25%20local-248D42?style=flat-square" alt="100% local transcripts" width="140" height="20" /></a>
</p>

<p align="center">
  <a href="#why-context-monitor">Features</a> ·
  <a href="#one-click-in-app-updates">In-App Updates</a> ·
  <a href="#quick-install">Quick Install</a> ·
  <a href="#privacy--opt-out">Privacy</a> ·
  <a href="#how-it-works">How It Works</a>
</p>

---

<table>
  <tr>
    <td align="center" width="50%">
      <img src="assets/screenshot-dark.png" alt="Context Monitor dark theme showing Gemini 4 Neon approaching auto-compact with early heads-up banner and learned chart guides" width="350" />
      <br />
      <sub><strong>Dark Theme · Early Auto-Compact Heads-Up</strong><br />Gemini 4 Neon (<code>512k</code>) with learned guides, image jump note &amp; Update pill</sub>
    </td>
    <td align="center" width="50%">
      <img src="assets/screenshot-light.png" alt="Context Monitor light theme showing Gemini 4 Neon right after automatic compaction with chart drop and helper totals" width="350" />
      <br />
      <sub><strong>Light Theme · Auto-Compact Recovery &amp; Helpers</strong><br />Clean post-compaction chart drop, plain-English recap &amp; subagent totals</sub>
    </td>
  </tr>
</table>

---

## Why Context Monitor?

Long agent sessions can fill up silently until an unexpected compaction or cold cache slows everything down. Context Monitor turns raw local transcripts into a quiet, plain-English dashboard that stays out of your way until you actually need it.

<table>
  <tr>
    <td valign="top" width="50%">
      <h3>📊 Calm Chat Space at a Glance</h3>
      <p>Leads with plain-English fullness tiers (<code>Plenty of room</code> → <code>Past halfway</code> → <code>Getting close to compact</code> → <code>Nearly full</code>), remaining headroom, and estimated replies left — aligned with Antigravity's <code>512k</code> Gemini window and clean <code>&gt;100%</code> overshoot display when a single step vaults past the ceiling.</p>
    </td>
    <td valign="top" width="50%">
      <h3>⚠️ Early Auto-Compact Heads-Up</h3>
      <p>Learns each model's real auto-compaction mark from your local history (pooling effort variants like <code>high</code> / <code>medium</code> while ignoring manual <code>/compact</code> and browser checkpoints). Draws amber <strong>Getting heavy</strong> and coral <strong>Auto-compact (observed)</strong> chart guides, plus a calm <code>75%</code> heads-up with <code>/compact</code> vs. fresh-chat guidance.</p>
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h3>💡 Quiet "Why it changed" Notes</h3>
      <p>Stays hidden on steady turns and surfaces a single clear note only when something notable happens — immediate post-checkpoint compaction confirmation, manual <code>/compact</code> vs. auto-compact, warm vs. cold model switches, fast-memory cooldown pauses, or large images, files, and parallel tool batches.</p>
    </td>
    <td valign="top" width="50%">
      <h3>⚡ Model-Aware Fast Memory</h3>
      <p>Shows prompt-cache reuse and cooldown timing tailored to each model family — <strong>Gemini</strong> (<code>5m</code> warm / <code>30m</code> cooling), <strong>Claude</strong> (live <code>5m</code> countdown), and <strong>OpenAI</strong> (<code>5m</code> warm / <code>10m</code> cooling) — alongside output, media, and nested subagent/swarm helper totals without double-counting.</p>
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h3>📈 Growth Chart &amp; Recent Replies</h3>
      <p>Stacked <strong>Reused</strong> vs. <strong>New</strong> token bars let you spot spikes immediately and click any bar to jump straight to that reply. Collapsible <strong>Recent replies</strong> list plain-English deltas, compaction and model-switch badges, tool chips, and hover/keyboard tooltips.</p>
    </td>
    <td valign="top" width="50%">
      <h3>🎨 Native Feel, Zero Bloat</h3>
      <p>Syncs automatically with Antigravity's light and dark themes, adapts cleanly to narrow sidebars, and respects <code>prefers-reduced-motion</code>. Pure Node.js ESM + vanilla HTML/CSS/JS with incremental byte-offset reads (<code>O(new bytes)</code>) and <strong>zero external dependencies</strong>.</p>
    </td>
  </tr>
</table>

---

## One-Click In-App Updates

<p align="center">
  <img src="assets/screenshot-updater.png" alt="Context Monitor in-app one-click update popover showing version upgrade and SHA-256 verification" width="380" />
</p>

Stay up to date without touching a terminal:

1. Context Monitor quietly checks GitHub Releases every 12 hours using conditional `ETag` requests (and fails silently when offline).
2. When a newer stable release ships, a subtle **Update** pill appears beside **Live** — click it to preview the version bump and release notes.
3. Click **Update to vX.Y.Z** to download the official `context-monitor.zip`, verify its `SHA-256` checksum and archive safety in pure Node.js, apply the update atomically with rollback protection, and restart automatically.
4. On a clean `main` Git checkout, it runs `git pull --ff-only`; on dirty branches or read-only folders, it never writes files and gives you a copyable OS-tailored command instead.

---

## Quick Install

**Requirements:** Google Antigravity (sidecar plugin support) and **Node.js 18+** on `PATH` — no `npm install` needed.

### Fast one-line install or update (no Git required)

Downloads the latest `context-monitor.zip` release and extracts it straight into your global Antigravity plugins folder:

- **macOS / Linux:**
  ```bash
  mkdir -p ~/.gemini/config/plugins && curl -fsSL -L https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest/download/context-monitor.zip -o /tmp/cm.zip && unzip -o /tmp/cm.zip -d ~/.gemini/config/plugins/ && rm -f /tmp/cm.zip
  ```
- **Windows (PowerShell):**
  ```powershell
  $p = "$env:USERPROFILE\.gemini\config\plugins"; New-Item -ItemType Directory -Force -Path $p | Out-Null; $z = "$env:TEMP\cm.zip"; Invoke-WebRequest -Uri "https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest/download/context-monitor.zip" -OutFile $z; Expand-Archive -Force -Path $z -DestinationPath $p; Remove-Item $z
  ```

<details>
<summary><strong>More install &amp; manual update options</strong> (ZIP download, Git clone, or project-only install)</summary>

#### Option A: Download the ZIP manually
1. Download `context-monitor.zip` from the [latest release](https://github.com/RazvanBugoi/antigravity-context-monitor/releases/latest).
2. Extract it so `plugin.json` lives at `.../plugins/context-monitor/plugin.json`:
   - **macOS / Linux:**
     ```bash
     mkdir -p ~/.gemini/config/plugins
     unzip -o context-monitor.zip -d ~/.gemini/config/plugins/
     ```
   - **Windows (PowerShell):**
     ```powershell
     New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins"
     Expand-Archive -Force -Path .\context-monitor.zip -DestinationPath "$env:USERPROFILE\.gemini\config\plugins\"
     ```

#### Option B: Clone &amp; update with Git
- **Install (macOS / Linux):**
  ```bash
  mkdir -p ~/.gemini/config/plugins
  git clone https://github.com/RazvanBugoi/antigravity-context-monitor.git ~/.gemini/config/plugins/context-monitor
  ```
- **Install (Windows PowerShell):**
  ```powershell
  New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.gemini\config\plugins"
  git clone https://github.com/RazvanBugoi/antigravity-context-monitor.git "$env:USERPROFILE\.gemini\config\plugins\context-monitor"
  ```
- **Update later:**
  ```bash
  git -C ~/.gemini/config/plugins/context-monitor pull
  ```

#### Option C: Project-only install (single workspace)
To enable Context Monitor for one repository only, clone or extract it into:
```text
<your-repo>/.agents/plugins/context-monitor/
```

</details>

### Activate &amp; Verify

1. **Reload or restart Antigravity** (or toggle **Context Monitor** in **Customizations / Plugins**) if the **Context** tab doesn't appear in the side pane right away.
2. Confirm everything is healthy at any time with the Antigravity CLI:
   ```bash
   agy plugin validate --strict ~/.gemini/config/plugins/context-monitor
   agy plugin list
   ```
   *(Your enabled/disabled setting is saved in `~/.gemini/config/config.json` and preserved across updates.)*

---

## Privacy &amp; Opt-Out

> **Your conversation transcripts never leave your machine.**
>
> Context Monitor is strictly read-only against local `transcript.jsonl` files under `~/.gemini/*/brain/` and queries conversation titles locally via `agentapi`. The only network traffic is checking public GitHub Releases for `RazvanBugoi/antigravity-context-monitor` every 12 hours (plus downloading verified release assets when you explicitly click **Update**).
>
> To disable release checks completely, set:
> ```bash
> CONTEXT_MONITOR_DISABLE_UPDATE_CHECK=1
> ```

---

## How It Works

<details>
<summary><strong>Architecture &amp; module overview</strong></summary>

The plugin registers a single sidecar exposed in Antigravity's auxiliary side pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`):

- [`sidecars/monitor/main.mjs`](sidecars/monitor/main.mjs) — Sidecar entrypoint and HTTP server bootstrap
- [`sidecars/monitor/service.mjs`](sidecars/monitor/service.mjs) — Route handlers, transcript discovery, ETag caching, unreadable-log handling, and helper aggregation
- [`sidecars/monitor/parser.mjs`](sidecars/monitor/parser.mjs) — Incremental byte-offset transcript parser, model metadata inference, and subagent/swarm rollup
- [`sidecars/monitor/compaction-learner.mjs`](sidecars/monitor/compaction-learner.mjs) — Capped, read-only startup scan and live median auto-compaction threshold learner
- [`sidecars/monitor/updater.mjs`](sidecars/monitor/updater.mjs) &amp; [`sidecars/monitor/updater-ui.js`](sidecars/monitor/updater-ui.js) — ETag release checker, pure-Node SHA-256 &amp; ZIP verifier, atomic updater, and popover UI

Whenever you switch conversations, the UI polls `/api/context` with an ETag keyed on the transcript's `mtime`, size, inode, helper transcripts, learned compaction-guide state, and release-updater state — keeping idle polling near-zero overhead while keeping focus and hover tooltips steady in place.

</details>

## License

[MIT](LICENSE)
