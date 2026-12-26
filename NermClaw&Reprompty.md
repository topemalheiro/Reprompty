# Unit tests to test everything from both works

# Security Vulnerabilities

## We need a master agent (root folder?) to review skills and stuff and overnight dreaming of local models aat most etc. + reviews of commits/prompt loops of weaker agents — scheduled

- We need KDE agent to prepare VMs for KDE and have VDs that are inside the VM, with their rectangle background Yellow to signify the VM. ![1797959475374](image/NermClaw+Reprompty/1797959475374.png)

> **Answer & Isolation Architecture:**
>
> Your screenshot shows the KDE Plasma panel Pager with a yellow highlight on one virtual desktop. Two isolation layers fit together cleanly here:
>
> 1. **NVIDIA NemoClaw / OpenShell (containers + Landlock + Seccomp):** Built on OpenShell containers rather than full VMs so agents retain low-overhead GPU access (`llama-server` / Ollama) while kernel-jailed: Landlock locks writes to `/sandbox` and `/state/...`, processes run non-root (`10001:10001`), and binary-scoped egress rules block unauthorized outbound traffic even under prompt injection.
> 2. **True Desktop/GUI VMs (QEMU/KVM + `virt-manager` / Looking Glass) on Yellow-badged KDE Virtual Desktops:** Reprompty requires `--remote-debugging-port=9222` on host VS Code (unsandboxed), so running untrusted agent/browser sessions inside a VM on dedicated KDE desktops gives full kernel/hardware isolation. Plasma's built-in Pager doesn't color individual desktop rectangles yellow natively, so a KDE agent would pair VM provisioning with a custom QML Pager plasmoid override (reading VM desktop IDs from Reprompty).

---

# Hermes — What Makes It Special (Worker, Learner & Research Brain)

* Layered Memory system (Token efficient? offload memory processing to local model in the off time? reviewed by cloud one later? UI for this? + Graphiti?)
* Self-improving skills loop.
* Modular skills, `agentskills.io`. Hermes Hub website
* IS there a website/UI for Hermes like the Open Claw's one below other than `agentskills.io`?
* ***FALKORDB? WHAT WAS THE OTHER ONE IN APERANT-MCP BESIDES GRAPHITI? DO WE EVEN NEED THESE? SPARSE + DENSE EMBEDDINGS? l reckon it was a local model for some embedding either one(?)**
  * **always? only for ocasions? local only? better options?**
* **[github.com/NVIDIA/NOCA](https://github.com/NVIDIA/NOCA) am i cooked on nPhorm?? possibly not since these tools need continuous input, at most an adjacent tool**

## Key Differentiators of Hermes Agent (`NousResearch/hermes-agent`, Python)

- **Self-improving skills loop (Skill Workshop):** Instead of only running static human-written prompts, Hermes abstracts successful multi-step workflows/**workarounds** into reusable `SKILL.md` skills (`~/.hermes/skills/`, `agentskills.io` compatible) and refines them as it runs them again.
- **Layered, cache-friendly memory + Honcho:**
  - *Hot prompt layer:* small bounded `MEMORY.md` (~800 tokens / ~2,200 chars) + `USER.md`(???) (~1,375 chars) frozen at session start so prompt prefix caching stays warm across turns (mid-session writes flush to disk for future sessions).
  - *Cold archive:* local SQLite + **FTS5** (???)(`state.db`) queried on demand via `session_search` + **LLM summarization** instead of stuffing history into context.
  - *Dialectic user modeling:* pluggable **Honcho** backend that reasons over user preferences/patterns and injects compact `<memory-context>` blocks per turn.
- **RL & fine-tuning heritage (Atropos + trajectories):** Native ShareGPT batch trajectory export, trajectory compression, and integration with Nous Research's **Atropos** async RL rollout system to **train/fine-tune tool-calling models from real trajectories. (nPhorm!! ?)**
- **6 execution backends (including serverless hibernation):** Runs tool execution across **Local**, **Docker(as in docker containers in the cloud, kubernetes etc?)**, **SSH**, **Modal?**, **Daytona?** (hibernating cloud sandboxes that sleep when idle and wake fast), **Vercel Sandbox**, and **Singularity/Apptainer**. seems like a bunch of features that I won't some perhaps but neat (as long as they don't cost extra tokens (?))
- **60+ built-in tools(WHICH TOOLS CROSSOVER CLAWS'???) & isolated subagent fan-out (fused with OpenClaws? can we set up so subagents with reprompty(we can obviosuly) but open internal subagents into chats? prolly can ofc it's oss):** Built-in shell, browser, file, automation, and web tools, plus subagent spawning where each worker gets its own context/terminal and collapses results back into the parent turn.
- **Model-agnostic & zero-telemetry default:** Works with 200+ models via any OpenAI-compatible endpoint (OpenRouter, Nous Portal, local `llama-server` / vLLM / Ollama) with zero telemetry phoning home by default.
- **Local Web UIs + (CLI APP?)(`hermes dashboard` `:9119` & `hermes webapp` `:9120`):** Answering your question above — **yes**, Hermes has full browser UIs beyond `agentskills.io`: `hermes dashboard` TUI? XXX (embedded TUI chat, 150+ settings tabs, `.env`/key manager, sessions & logs, cron jobs, skills & MCP catalog, token/cost analytics), `hermes webapp`(does it show all of dashboard features?), plus community 3-panel UIs like `hermes-webui`. WE NEED AS A TAB IN REPROMPTY + FUSED WITH WHATEVER OPENCLAW HAS +  SCRIPT THAT CONTINUES FUSING BOTH AS THEY UPDATE

## Answers to Your Hermes Questions

- **Token efficient?** Yes — tiny frozen `MEMORY.md`/`USER.md` preserves KV prefix cache, FTS5 loads old sessions only when searched, and Honcho injects concise inferred user context(WE NEED A LOCAL MODEL TO RUN THOSE?****). Caveat: Hermes's own system prompt + tool definitions cost ~11k tokens, so point it at `llama-server --ctx-size 32768`??*****? RELATED?.
- **Offload memory processing to a local model in off-time, reviewed by cloud later?** Not automated out of the box yet, but very natural to wire: scheduled off-time cron/consolidation jobs can run against your local `llama-server` (managed in Reprompty's `Llama.cpp` tab) to digest logs and stage **candidate** memories/skills, leaving only **promoted candidates** or **risky diffs for a cloud agent** (Claude Code / Gemini / Opus) ***to review later.***
- **Graphiti?** Works cleanly as a companion temporal knowledge graph (MCP / external memory backend) for tracking structured cross-agent project entities and decisions — fitting Reprompty's `PortainerTab.tsx` (Graphiti Compose toggle) and `ROADMAP.md` shared-history plans. *FALKORDB? WHAT WAS THE OTHER ONE IN APERANT-MCP BESIDES GRAPHITI? DO WE EVEN NEED THESE? SPARSE + DENSE EMBEDDINGS?

---

# OpenClaw — What Makes It Special (Always-On Switchboard, Channels & Surfaces)

- Dreaming
- Lots of MCPs, as in for discord whatsapp etc. (DO THESE WORK INSIDE THE COMPUTER AS WELL IN THE BACKGROUND??)

![1797941972058](image/NermClaw+Reprompty/1797941972058.png)

## Key Differentiators of OpenClaw (`openclaw/openclaw`, TypeScript / Node.js)

- **Gateway-first architecture (`:18789`) & true multi-agent routing:** Built from the ground up as a persistent control plane / switchboard that routes channels, accounts, webhooks, or teams to **separate, isolated agent workspaces** (independent personas via `SOUL.md`, separate memory scopes, separate tool allowlists).
- **Dreaming + Dream Diary UI (shown in your screenshot):** Scheduled 3-phase background memory consolidation cycle — **Light Sleep** (dedupes & stages daily `YYYY-MM-DD.md` logs + recall traces), **REM** (reflects over multi-day themes/candidates), **Deep Sleep** (strict scoring/diversity/recall gates before promoting anything into durable `MEMORY.md`) — paired with the visual **Dream Diary** UI tab* **reprompty**.
- **Live Canvas & A2UI (Agent-to-UI):** Lets the agent render and mutate live interactive visual canvases, diagrams, workflows, forms, and custom UI surfaces alongside chat instead of limiting output to Markdown text. *+**ROADMAP**?
- **Companion Device "Nodes" (Desktop + Mobile Hardware Bridge ´+ORCA?):** Pairs remote/local device companion apps (macOS menu bar app, Windows hub, iOS & Android apps) as addressable nodes so the gateway agent can trigger OS notifications, capture **camera/screen feeds**, read location, and execute host/device actions remotely.
- **Voice Wake & Talk Mode:** Hands-free wake-word detection, real-time audio streaming, **TTS(+ ROADMAP ON EVERY EXTENSION CLI BUTTON LIKE KILO? ??WHAT EXACTLY IS THIS)**, and **voice calls** (FROM WHAT? + CHATGPT APP) across nodes and voice channels.
- **Dedicated Managed Browser Control (Playwright / CDP):** Built-in browser control service maintaining isolated authenticated browser profiles for scraping, **form-filling?(? HOW GOOD BETTER THAN nPhorm? *make a prompt asking claude to fill whole form!!! PERHAPS STILL MORE EXPENSIVE THAN LOCAL + CLOUD SERVICE*)**, JS eval, and DOM automation.
- **24–50+ native messaging channels (in the background) + MCP:** Channels like **Discord, WhatsApp, Telegram, Slack, iMessage, Signal, Matrix, Teams, Zalo, Twitch, Nostr** run inside OpenClaw's **always-on background daemon** (`openclaw gateway`), NOT just on-demand MCP calls — so answering your question: **yes, they stay connected and act in the background inside your computer/sandbox even when you aren't looking at a chat window.** (OpenClaw also supports external MCP tool servers via `openclaw mcp add` / MCPorter.)
- **ClawHub (`clawhub.com`) & Control UI:** Huge community library of skills (`SKILL.md`-compatible with Hermes) plus the all-in-one **Control Web UI** **CONTINUITY AND FUSED WITH HERMES'!**(`Chat`, `Channels`, `Instances`, `Sessions`, `Usage`, `Cron Jobs`, `Agents`, `Skills`, `Nodes`, `Dreaming`).

---

# Hermes vs OpenClaw: Overlap, Already Fused in `NermClaw`, and Yet to Fuse

| Area                                 | Hermes                                                                            | OpenClaw                                                                      | Status in`NermClaw/` (`claw-hermes` + `nermclaw`)                                                                                                                                                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Core philosophy**            | Single self-improving agent & research brain (Python)                             | Multi-agent, multi-device Gateway & switchboard (Node/TS)                     | **Complementary.** `nermclaw` wraps both via `claw_hermes` WebSocket `EventBus` (`:18790`) + `/hermes`, `/openclaw`, `/both` dispatch.                                                                                                                          |
| **Messaging channels**         | Core channels (Telegram, Discord, Slack, WhatsApp, Signal, email, SMS)            | ~24–50+ channels (adds iMessage, Matrix, Teams, Zalo, WeChat, Twitch, Nostr) | **Partially fused:** `claw_hermes/openclaw.py` probes & delivers via OpenClaw `:18789` (`secure_deliver` enforces channel allowlists); bidirectional live daemon wiring is still v0.3.                                                                                  |
| **Memory & Dreaming**          | Bounded`MEMORY.md`/`USER.md` + SQLite FTS5 + Honcho dialectic profiles        | `YYYY-MM-DD.md` + `MEMORY.md` + 3-phase Dreaming & Dream Diary            | **Fused at schema level, not live:** `claw_hermes/memory.py` implements ULID `Event` + SQLite/FTS5 `SqliteMemoryBroker`; live Hermes Honcho + OpenClaw Dreaming bridge is not wired yet.                                                                                |
| **Skills (`SKILL.md`)**      | Autonomous skill synthesis + Skill Workshop +`agentskills.io`                   | 100+ built-in skills + ClawHub marketplace                                    | **Built (`v0.2`):** `claw_hermes/skill_cli.py` validates dual-runtime `runtimes: [hermes, openclaw, both]` `SKILL.md` manifests; auto-synthesizing cross-runtime skills is `v0.5`.                                                                                  |
| **Background automation**      | Natural-language cron + Atropos batch rollouts                                    | Cron Jobs tab + webhooks + PubSub + Dreaming schedule                         | **Separate today.** Each upstream runtime still schedules its own jobs independently.                                                                                                                                                                                         |
| **Web UI**                     | `hermes dashboard` (`:9119`), `hermes webapp` (`:9120`), `hermes-webui` | Control UI (`Dreaming`, `Nodes`, `Canvas`, `Channels`, etc.)          | **Neither UI auto-launched by `NermClaw` yet.**                                                                                                                                                                                                                             |
| **Hardware & visual surfaces** | Code/terminal/VPS/Docker/Modal/Daytona/SSH execution                              | Live Canvas / A2UI + macOS/iOS/Android Nodes + Voice Wake + managed browser   | **OpenClaw exclusive.**                                                                                                                                                                                                                                                       |
| **Self-improvement & RL**      | Trajectory logging + compression + Atropos RL + Skill Workshop                    | Static`SOUL.md` / human-authored skills                                     | **Hermes exclusive.**                                                                                                                                                                                                                                                         |
| **Sandboxing & policy**        | Optional Docker/Modal/Daytona/Singularity backends; zero telemetry                | Host/container gateway                                                        | **`NermClaw` adds the unifying wrapper:** `nermclaw/config_gen.py` generates NemoClaw `v1alpha1` dual-sandbox YAML + hardened Docker Compose; `nermclaw/policy.py` scrubs secrets & writes `audit.jsonl` (live OpenShell `nc-fabric` images still manual/future). |

---

# Reprompty vs NermClaw: Where They Meet (and Don't Yet)

- **Reprompty** orchestrates **GUI IDE agents on your local OS desktop** (VS Code with Claude Code, Codex, Kilo Code, Kimi Code, Antigravity via CDP/IPC; KDE Activities & per-Activity Virtual Desktop UUIDs via KWin; multi-monitor layouts + sash width; reboot restore via `last-session.json`; 5h/weekly usage throttles; 39 built-in MCP tools + custom script→MCP compiler; local `llama-server` & Portainer/Graphiti tabs).
- **NermClaw** orchestrates **headless/always-on bot & memory runtimes** inside strict sandboxes (messaging gateways, Honcho/FTS5 memory, RL/learning loop, Landlock + egress enforcement).
- **Overlap & next integration points (yet to fuse):**
  1. **Local inference (`llama.cpp`) & off-time memory/dreaming:** Reprompty's `LlamaCppTab` can host the local `llama-server` that Hermes/OpenClaw/NermClaw uses for cheap overnight memory processing & skill distillation before cloud agents review results.
  2. **Graphiti / shared memory:** Both aim to unify agent memory (Reprompty's Graphiti toggle + roadmap "Shared chat history" vs NermClaw's `SqliteMemoryBroker` / Honcho / Dreaming), not yet wired together.
  3. **Remote mobile control:** NermClaw's OpenClaw background channels (WhatsApp/Discord/Telegram) could dispatch tasks into Reprompty's MCP server (`spawn_window`, `send_prompt`, `list_activities`).
  4. **Security / Yellow VM desktops:** NermClaw brings container/Landlock sandboxing for headless bots; Reprompty + KDE agent can add yellow-highlighted Virtual Desktops backed by real GUI VMs for untrusted IDE work.
