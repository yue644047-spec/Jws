<div align="center">

# Jws (Jarvis)

**Local-First Personal AI Second Brain, Multi-Agent Workbench & Mobile Auto-Capture System**

Capture context automatically from Android & HarmonyOS, organize everything in a private Markdown/JSON knowledge hub on your PC, and orchestrate specialized AI agents — **100% local-first, zero cloud lock-in.**

<p>
  <a href="./README.md"><strong>English</strong></a> ·
  <a href="./README_ZH.md">简体中文</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Docs</a>
</p>

<p>
  <a href="https://github.com/yue644047-spec/Jws/actions/workflows/verify.yml">
    <img src="https://github.com/yue644047-spec/Jws/actions/workflows/verify.yml/badge.svg" alt="CI Verify" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" />
  </a>
  <img src="https://img.shields.io/badge/Node.js-22%2B%20%7C%2024%2B-339933?logo=node.js&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Mobile-Android%20%26%20HarmonyOS%205-0A59F7" alt="Android & HarmonyOS" />
  <img src="https://img.shields.io/badge/Privacy-100%25%20Local--First-black" alt="Local-First" />
</p>

</div>

---

<p align="center">
  <img src="./diagrams/jws-overview/architecture.png" alt="Jws Personal Control Center Architecture" width="100%" />
</p>

## Why Jws?

Modern personal AI tools force a painful tradeoff: either hand over all your messages, notes, and schedules to a cloud vendor, or stitch together fragile scripts that break after a reboot.

**Jws** turns your always-on Windows PC into a private **Personal Jarvis Hub** connected directly to your phone:

- **Zero-friction capture**: Android & HarmonyOS companion apps silently queue notifications, incoming SMS, verification codes, clipboard items, and optional screen captures directly to your PC over LAN or your own HTTPS tunnel.
- **Private second brain**: Every captured item is preserved as plain Markdown + structured local state (`hub/data/`). Optional local **Ollama** classification runs completely offline.
- **Actionable multi-agent workbench**: Turn raw commitments, meetings, and tasks into tracked follow-ups, multi-agent plans, market alerts, and code-review pipelines — with explicit human confirmation before any external side effect.

---

## Core Features

| Module | What It Does | Status |
| :--- | :--- | :--- |
| **Personal AI Workbench** | React desktop/web workspace uniting project spaces, threads, knowledge base, global Q&A, and a shared local brain (`hub/data/brain/local-brain.json`). | Ready |
| **Mobile Auto-Capture** | Native **Android** (Java, API 29+) and **HarmonyOS 5** (ArkTS/ArkUI + C++, API 12) apps with offline persistent queues, idempotent delivery, notification/SMS capture, and OTP auto-recognition. | Android Ready / HarmonyOS Core Ready |
| **Encrypted Mobile Alerts** | One-time encrypted pairing with auto-reconnect, offline alert retention, and delivery receipts (`pending` → `delivered` → `opened`), honoring quiet hours and rate limits. | Ready |
| **Task Follow-up & Multi-Agent Runtime** | Extracts owners and deadlines from commitments, links local context, coordinates 5 specialized roles (Coordinator, Work, Memory, Schedule, Execution), and resumes cleanly across restarts. | Ready |
| **24/7 Market & Macro Agent** | Monitors OKX public tickers (`BTC`, `ETH`, `ZEC`) every 60s, scans global news (BBC, DW, Al Jazeera) every 5m, tracks BLS/FOMC calendars, and runs DeepSeek-powered daily briefings & 7/30-day reviews. | Ready |
| **Multi-Agent Tracked Director Flows** | Splits requirements into specialized roles (architect, UI design, frontend, backend, security QA, readonly reviewer) and executes across 3 isolated tracks: read-only design handoff, Git worktree engineering, and read-only verification. | Ready |
| **Local Project Agents (MCP + Intent Routing)** | Discovers local projects under your workspace root via `AGENTS.md` / `README.md` / skills, automatically routes natural-language requests (e.g., resume, bid/tender, official docs) to the matching local project, and exposes a zero-dependency stdio MCP Server (`workbench/mcp/local-agents-mcp.mjs`). | Ready |
| **Multi-Model Coding Control** | Orchestrates requirement planning, DeepSeek development, and independent Codex/Antigravity verification with strict Git delivery gates. | Optional / Extensible |

---

## Quick Start

### 1. Try the Zero-Config Live Demo (30 Seconds)

Want to explore the multi-agent workbench and follow-up flow without configuring any phone, API key, or Ollama model?

```bash
git clone https://github.com/yue644047-spec/Jws.git
cd Jws
node scripts/start-demo.mjs
```

Open **`http://127.0.0.1:7790`** (Collaboration view: `#work`).  
Demo data is isolated in `artifacts/jarvis-demo/` and never triggers OS notifications or touches your clipboard. Press `Ctrl+C` to stop.

### 2. Run the Full Personal Workbench

**Prerequisites**: Node.js `22+` (recommended `24.14+`) and `pnpm` (`11+`).

```bash
pnpm install
pnpm start          # Production mode: Hub + Workbench API + Frontend
# or
pnpm dev            # Development mode with frontend HMR
```

- The Workbench binds dynamically on `127.0.0.1` (printed as `__JWS_WORKBENCH_URL__`, or pass `--port <PORT>`).
- The Hub listens on `127.0.0.1:7788` (health check: `/api/health`) and generates a Bearer token in `hub/config.json` on first run.
- Prefer running only the lightweight Hub without third-party dependencies? Run `.\Start-Hub.ps1` (Windows) or `cd hub && npm start`.

> **Offline / No-LLM Mode**: Set `"enableAi": false` in `hub/config.json`. Jws will still ingest, archive Markdown, run rule-based classification, and execute the multi-agent runtime even when Ollama or cloud APIs are unavailable.

### 3. Connect Local Project Agents via Standard MCP

Jws ships a zero-dependency stdio MCP Server (`workbench/mcp/local-agents-mcp.mjs`) exposing `list_local_agents`, `inspect_local_agent`, `run_local_agent_command`, and `invoke_local_agent` so any MCP-compatible client (Antigravity, Codex, Cursor, Claude, etc.) can discover and invoke your local specialized projects safely within their own directories:

```json
{
  "mcpServers": {
    "jws-local-agents": {
      "command": "node",
      "args": ["<path-to-Jws>/workbench/mcp/local-agents-mcp.mjs"],
      "env": {
        "JWS_PROJECTS_ROOT": "D:\\app"
      }
    }
  }
}
```

---

## Architecture

<p align="center">
  <img src="./diagrams/second-brain/architecture.png" alt="Jws Second Brain Architecture" width="100%" />
</p>

### Repository Layout

```text
Jws/
├── hub/            # Local ingestion Hub (port 7788), Markdown archive, brain memory,
│                   # multi-agent runtime, OKX & macro intelligence engine
├── workbench/      # Personal Workbench backend + React frontend (projects, threads, Q&A)
├── desktop/        # Windows desktop shell, tray menu & workbench host
├── android/        # Native Android companion app (Java, SDK 35 / API 29+)
├── mobile/         # Native HarmonyOS 5 companion app (ArkTS/ArkUI + C++, API 12)
├── diagrams/       # Interactive HTML/SVG/PNG architecture & second-brain atlases
├── docs/           # System design specs, protocols, roadmap & feature guides
└── scripts/        # Demo runner, verification scripts & workspace utilities
```

---

## Mobile Companion Apps

Both mobile apps push to `POST /api/items` using a shared Bearer token and idempotent `(device, clientId)` delivery with offline disk queues.

| Platform | Directory | Stack | Build / Package |
| :--- | :--- | :--- | :--- |
| **Android** | [`android/`](./android/README.md) | Java, Android 10+ (API 29+) | Android Studio or `.\Build-Android.ps1` → `artifacts/android/Jws-android-debug.apk` |
| **HarmonyOS** | [`mobile/`](./mobile/README.md) | ArkTS / ArkUI + C++, HarmonyOS 5.0 (API 12) | Open `mobile/` in DevEco Studio and build signed HAP |

Point the mobile app to your PC's LAN address (e.g. `http://<PC-IP>:7788`) or your own public HTTPS reverse proxy (do **not** append `/api/items`).

---

## Privacy & Safety Guarantees

- **100% Local Data Ownership**: Raw captures, Markdown notes, agent memory, and market reports live exclusively under `hub/data/` (git-ignored by default).
- **Zero Unintended Leakage**: Tokens and API keys are never committed or printed to logs. Jws **never** reads your historical SMS database (only live authorized broadcasts/notifications).
- **Human-in-the-Loop**: External actions produced by agents are staged for explicit confirmation before execution.
- **Corruption-Safe Storage**: Atomic writes and identity checks prevent accidental overwrites when data files are damaged or shared across processes.

---

## Verification & Testing

Run the full test suite and frontend build locally (matches GitHub Actions CI):

```bash
pnpm run verify
```

Or run individual checks:

```bash
pnpm run test:hub                # Hub ingestion, runtime, market & crypto agent tests
pnpm run test:workbench          # Workbench server & host tests
pnpm run test:desktop            # Desktop shell tests
pnpm run typecheck:frontend      # React frontend TypeScript check
node scripts/check-mobile.mjs    # HarmonyOS static & queue verification
node scripts/test-android-core.mjs # Android file queue & recovery tests (JDK 17/21)
```

---

## Documentation

| Topic | Document |
| :--- | :--- |
| Engineering Architecture (v0.7) | [docs/system-design-v0.7.md](./docs/system-design-v0.7.md) |
| V1.0 Roadmap & IoT Evolution | [docs/roadmap-v1.0.md](./docs/roadmap-v1.0.md) |
| Implementation Plan & Progress | [docs/PLAN.md](./docs/PLAN.md) |
| Interactive Architecture Atlas | [diagrams/system-architecture/index.html](./diagrams/system-architecture/index.html) & [diagrams/second-brain/index.html](./diagrams/second-brain/index.html) |
| Workbench Usage & Security | [workbench/README.md](./workbench/README.md) |
| Multi-Agent Runtime Spec | [docs/agent-runtime.md](./docs/agent-runtime.md) |
| Task Follow-up Workflow | [docs/assistant-workflow.md](./docs/assistant-workflow.md) |
| Auto-Capture & Mobile Protocols | [docs/automatic-collection.md](./docs/automatic-collection.md) · [docs/mobile-platforms.md](./docs/mobile-platforms.md) · [docs/harmonyos-integration.md](./docs/harmonyos-integration.md) |
| Market & Crypto Agent Guide | [docs/external-market.md](./docs/external-market.md) · [docs/crypto-agent.md](./docs/crypto-agent.md) |

---

## Contributing & License

Contributions, bug reports, and feature ideas are welcome! Feel free to open an [Issue](https://github.com/yue644047-spec/Jws/issues) or submit a Pull Request.

This project is licensed under the [MIT License](./LICENSE).

---

<div align="center">
  <strong>If Jws inspires your own local-first AI setup, consider giving it a Star!</strong>
</div>
