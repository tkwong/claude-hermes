# Fix 4 + Fix 5 — 點做

Follow-up to `INCIDENT-20260906-stuck-obligations-root-cause.md`.
Written 2026/09/06. Every claim below marked ✅ was checked empirically on the Air
today; anything unverified says so.

---

## 背景 — 個 blind spot 喺邊

`channel-shim.ts:1211-1216`：

```ts
emitInbound(content, meta);              // MCP notification — fire-and-forget
if (seq !== undefined) {
  writeFrame({ type: "inbound_ack", sessionKey: SESSION_KEY, seq });   // 無條件
}
```

MCP notification 冇 response，所以 shim 真係唔知 client 收唔收到。個 ack 嘅真正意思
係「我寫咗落 socket」，但 `ipc.ts:741` 收到就 `markDelivered(db, seq)`，個 row 由此
變成「條 lane 收到咗」。中間差咗成個 client-side zod validation。

同一個 file 入面已經有正確 pattern 嘅先例：`!channelReady` 嗰個 branch（issue #11）
就係**特登唔 ack**，等真係 emit 到先 ack。

---

## Fix 4 — `delivered` ≠ 收到

### 4a · 喺 emit boundary 直接殺咗成個 bug class（推薦，即刻做）

唔好 validate，要 **normalise**。`emitInbound` 之前把 meta 全部 coerce 做 string：

```ts
const safeMeta = Object.fromEntries(
  Object.entries(meta).map(([k, v]) => [k, typeof v === "string" ? v : String(v)]),
);
```

已經 ship 咗嗰個 `meta.inbound_seq = String(seq)` 就係呢樣嘢嘅單一 field 版本。做成
generic 之後，下次有人加 field 就永遠唔會再中同一鋪 —— 而**而家就有人加緊**：另一條
session 嘅 mattermost WIP 正在 `inbox.ts` 加 `source`。

- 成本：`channel-shim.ts` 大約 4 行。
- Deploy：shim 係 plugin cache，每次 lane spawn 重新讀 —— **唔使等 04:35 restart**。

### 4b · 拆開 sent / acknowledged

`inbox.ts` 而家係 `pending | delivered | answered`（line 34）。**加 column，唔好加第四個
state** —— 加 state 會撞爛 `replayFor`（line 486）同 `MAX(seq) WHERE state='delivered'`
（line 508）。

- `delivered_at` 保持原意 = shim ack 咗（= *sent to the lane*）
- 新 `observed_at` = client 真係收咗（= *acknowledged*）

`observed_at` 嘅 ground truth ✅ **今日喺 Air 上面實測到**，係 client 自己本 log：

```
~/Library/Caches/claude-cli-nodejs/<cwd 將 / 換成 ->/mcp-logs-plugin-discord-discord/*.jsonl
```

收到 →
```json
{"debug":"notifications/claude/channel: [2026-06-10 21:55:46 UTC+8]\n[Discord from ...]", ...}
```

拒收 →
```json
{"debug":"Connection error: Uncaught error in notification handler: ProtocolError: Invalid params for notification notifications/claude/channel: meta.inbound_seq: Invalid input: expected string, received number", ...}
```

Row schema 穩定：`{timestamp, sessionId, cwd, debug|error}`。

> ⚠️ **最大陷阱**：嗰句拒收係 keyed **`debug`**，唔係 `error`。成棵 tree sample 落去
> 係 14478 個 `debug` 對 35 個 `error`。即係話一個「tail 住啲 error」嘅實現，會啱啱好
> 漏咗嗰行害咗 65 次 recycle 嘅嘢。**一定要 filter 段文字**（`ProtocolError` /
> `Invalid params for notification`），唔好 filter 個 key。

`sessionId` 亦都喺行入面，所以可以歸咎返去邊個 lane session。

### 4c · `delivered` 但一直冇 `observed` → alert

呢個先係真正缺咗嗰個警報。就算唔做 4b 全套 plumbing，periodic 掃條 lane 個 log dir 揾
`ProtocolError` + 叫一次 `onAlert` ≈ 30 行，當日第一分鐘就會叫。

✅ 證據：嗰晚 client 一共嗌咗 **18 次**，`2026-09-05T20:50:11Z` → `2026-09-06T00:08:14Z`，
之後 fix 落咗就再冇。個 signal 一直都喺度，只係冇人讀。
（18 < 65 recycles 係因為 log 逐個 lane session rotate，唔係每次都留低。）

✅ **Negative control**（09/07 喺 Air 行完）：三個 hermes log dir 全部 grep 過
`inbound_seq` / `Invalid` —— **零 hit**，包括行緊嗰個
`runtime/.claude/hermes/logs/daemon.log`（2.4 MB，Sep 6 23:34 仲寫緊）。即係話個
rejection 喺 daemon 側**完全冇存在過**：唯一寫低咗嘅地方就係 client 自己本 MCP log。
呢個就係 Fix 4 講嗰句「將 client 啲 notification error 拉入 daemon log」嘅實際缺口 ——
唔係「個 alert 太靜」，係「個 event 由頭到尾未入過 daemon 個世界」。

### 建議次序

**4a 即刻**（hot-patch，殺 class）→ **4c 跟住**（平，補返個警報）→ **4b 想個 state 誠實先做**
（改動最大，而 4a+4c 已經移走咗個 failure mode）。

---

## Fix 5 — deterministic protocol error 唔好 recycle

### 先講一個要緊嘅發現：現有 `overload` 機制**延伸唔到**呢度

`paneUpstreamBlock`（`transcript-activity.ts:189`）係一個 **pure function over tmux pane
text**。Schema rejection 喺 pane **咩都唔會 render** —— 呢個正正就係當晚零 alert 嘅原因。

所以喺 `BLOCK_FRAGMENTS`（line 150）加個 regex 係**完全冇用**。Fix 5 要一個**新 signal
source**，之後先可以 reuse 現有個 hold branch。

### 形狀

1. 新 detector `laneProtocolError(cwd, sinceMs)`，放新 module，行文照抄 `paneUpstreamBlock`
   個 shape（單一用途、易 test），讀上面嗰個 jsonl。
2. `UpstreamBlockKind`（`transcript-activity.ts:128`）加 `"protocol"`。
3. `sessions.ts:2907` 個 SLA sweep 一齊查：
   ```ts
   const upstreamBlock = busyStatus === null
     ? (paneUpstreamBlock(pane) ?? laneProtocolError(entry.cwd, entry.lastSpawnAt))
     : null;
   ```
4. `"protocol"` 比 `overload` **更惡劣**：overload 自己會清，schema mismatch 永世唔會清。
   所以佢**唔應該**行 `sessions.ts:2947` 個 poke-retry backoff —— 退避幾多次都係同一個結果。
   應該係：hold 一次、alert 一次（連 raw line **同埋行緊嘅 sha**）、之後唔再 retry。
5. Channel notice 落 `sessions.ts:2926`，house style 粵 / EN：
   ```
   🧩 Shim 同 client 個 schema 對唔上 — 重啟冇用,要 patch (sha <short>) /
   shim-client schema mismatch — a restart won't help, this needs a patch
   ```

**點解一定要報 sha**：iMac 就係俾一個 `git checkout` 令個 fix 消失返。個 alert 講明條
lane 行緊邊個 sha，先至睇得出邊部機 drift 咗返轉頭。

### 一個要留意嘅 risk（未驗證）

`entry.cwd` 同 client 寫落 log 嗰個 `cwd` 要夾得返。Daemon lane 係
`/Users/benjaminwong/Projects/claude-hermes/runtime` —— ✅ 呢個對得返。但係冇 per-chat
cwd mapping 嘅 DM lane 會行喺 daemon state dir，所以個 encoding 一定要由條 lane
**resolve 咗之後**嗰個 cwd 計，唔可以用 config 入面寫嗰個。

---

## 唔喺 scope

呢兩條全部掂 `sessions.ts` / `ipc.ts` / `inbox.ts`，而個 checkout 三部機共用、另一條
session 有 mattermost WIP 未 commit。除咗 4a（shim hot-patch，唔使 restart）之外，其餘
應該一個 PR 一件事，等 04:35 window。
