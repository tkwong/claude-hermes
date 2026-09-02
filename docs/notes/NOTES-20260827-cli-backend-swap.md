# 換 CLI backend（opencode / codex）值唔值？— 2026/08/27

**問題**：「太靠 Claude Code，佢死晒 lane 都死，換 opencode / codex 得唔得？」

**結論：技術上得，但換 CLI 救唔到你嘅真死因。真兇係 provider，唔係 binary。**

---

## 1 · 真實死因（實數，唔係估）

當前 `runtime/.claude/hermes/logs/daemon.log`（今次 daemon lifetime）嘅 recycle 分佈：

| 次數 | 原因 | 邊層 |
|---:|---|---|
| 73 | reply-SLA breach (sweep) | **hermes 自己嘅邏輯** |
| 29 | context-relief reset (manual) | hermes 自己 |
| 11 | connect timeout (no hello) | hermes ↔ shim |
| 7 | tmux session died | host / tmux |
| 2 | autocompact thrash auto-reset | hermes 自己 |
| 2 | shim wedged — no pong | hermes ↔ shim |
| 1 | relay prompt unanswered | Claude Code TUI |

真 upstream error：**6 次** `API Error: Repeated 529 Overloaded errors. The API is at capacity`。

**冇一次係「claude binary 自己死」。** 排頭三位全部係 hermes 自己嘅 SLA / relief / IPC 邏輯 —
換做 opencode 一模一樣會發生。唯一「全艦隊同時冧」嗰種係 529（Anthropic API 容量），
而嗰個係 **provider 層**，唔係 CLI 層：opencode 指返 Anthropic ＝ 零冗餘。

## 2 · 換 CLI 要拆幾多？（讀 code 確認）

Lane 唔係「跑個 CLI」，係跑 Claude Code **獨有嘅五個介面**：

1. **Channel protocol** — `claude --channels plugin:discord@claude-plugins-official`
   （`src/broker/sessions.ts:1709`）＋ shim 出 `notifications/claude/channel` 同 `reply` tool
   （`src/shim/channel-shim.ts`）。**成個 inbound/outbound 就係呢個。** opencode / codex 冇對應物 —
   要重寫一套 transport。
2. **Pane status scraping** — `parsePaneStatus()` 認 Claude Code 自己嘅 spinner
   （`✶ Cogitating… (1m 17s · ↓ 4.9k tokens)`，`src/broker/transcript-activity.ts`）。
   wedge 偵測 + activity feed 全靠佢。
3. **Transcript JSONL** — `~/.claude/projects/<slug>/<sessionId>.jsonl`
   （`src/runtime/claude-paths.ts`）餵 SLA「答咗未」predicate 同 `/context`。
4. **TUI selector relay** — `sessions.ts:891-1000` 逐行 parse Claude Code 個 dialog 排版，
   用嚟撳掉 trust / upsell prompt。
5. **雜項** — hooks（SessionStart / UserPromptSubmit / PreToolUse command floor）、skills、
   CLAUDE.md、`--strict-mcp-config` / `--mcp-config`、`--resume <sessionId>`、
   `/model` `/effort` send-keys。

即係話：換 CLI ＝ 重寫 lane 層，唔係加個 config flag。
（唯一已有嘅 seam 係 `src/runtime/claude-cli.ts` 個 `HERMES_CLAUDE_BIN` — 但佢淨係換 argv[0]，
上面五樣一樣都冚唔到。）

## 3 · 平價方案：seam 已經喺 provider 層

`config.laneApi = { baseUrl, keychainService }`（`src/config.ts:558`）＝ lane 已經行緊 cliproxy。
**upstream provider 喺呢度換，唔使掂 Claude Code。**

現況缺口（已核對 code）：
- `RATE_LIMIT_PATTERN` + `settings.fallback.model` **只存在於 `src/runner.ts`**（metered `claude -p`
  路徑：heartbeat / scheduled job）。
- Broker lane（interactive tmux）**識偵測 529/429 並 hold**（`sessions.ts:2814`，出 🚦 banner，
  正確地唔重啟），但 **冇 provider fallback** — 佢淨係等。

→ 最抵嘅一步：**畀 lane 層都有 fallback**，529/429 hold 嗰陣經 cliproxy 轉去第二個 upstream
（GLM / 其他），而唔係乾等。改動範圍細，唔使碰 channel protocol。

## 4 · Recommendation

1. **唔好換 CLI。** ROI 差：重寫 lane 層去救一個佔 6/125 事件、而且換咗 CLI 都未必救到嘅 failure class。
2. **做 lane-level provider fallback**（上面 §3）— 呢個先係「529 唔想再全艦隊靜」嘅正解。
3. **真正嘅頭號問題係 reply-SLA breach（73 次）** — 佔一半以上 recycle。想 lane 穩啲，
   應該去查呢個，同 CLI 完全無關。
4. **Codex / opencode 可以做「第二艦隊」** — 開獨立 project 跑獨立嘢，唔好撈埋落 hermes lane 層。
   要冗餘就冗餘喺 provider 同工作流，唔好冗餘喺 transport。

---
*Evidence: 上面所有數字同 file:line 都係 2026/08/27 即場讀 code / log 得出。*
