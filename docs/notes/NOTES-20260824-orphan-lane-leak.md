# iMac 「hello token mismatch」loop — 真因同兩個 bug

2026/08/24 21:30–21:45 HKT · 喺 iMac 上量到，Air / mini 未見（未驗證係咪 machine-specific）

## 症狀

`daemon.log` 每 10 秒兩行，一日累積 **4372 行**：

```
[broker-ipc] hello token mismatch for workspace:cf7a1de8f12b; closing socket
[broker-ipc] hello token mismatch for workspace:674c31680275; closing socket
```

## 錯誤假設（要記住點解錯）

1. 「token 對唔上 ⇒ 條 lane 覆唔到」— **錯**。同一時間 `onReply` 成功、sweep 讀到 pane、
   post-final ⏳ 都出到。真 lane 一直健康。
2. 「registry 個 token 同 pane env 唔同步」— **錯**。逐條 sha256 比對，三條全部 `MATCH=True`。

## Bug 1 — `tmux kill-session` **殺唔死** pane 入面嘅 `claude`

實測（`kill-session` 之後即刻數）：

| | |
|---|---|
| `tmux list-panes -a` | 1 個 pane |
| `pgrep claude --channels` | 3 個 process |

被 kill 嗰兩個 session 嘅 `claude`（38177 / 38453）**照樣 alive**，parent 仲係 tmux server
（38176，本身已經 `ppid=1`）。呢啲孤兒帶住上一代 token，個 shim 每 10 秒重連一次 →
永遠 mismatch。

連鎖後果，全部實測到：

- **雙重扣數** — 兩個 `claude` process `--resume` 同一份 transcript
  （`8bd0fd27…` 同 `564689c4…` 各兩個），孤兒行咗 **6h28m** 先被清。
- `reconcileOnBoot()` 個 comment 講明佢就係要防止「cold-starting a SECOND claude for the
  same key (double-billing)」— 而佢正正喺度失效。每次 restart 漏多一代
  （iMac 今日 restart 咗 6 次：04:39 / 13:33 / 13:51 / 14:09 / 15:08 / 15:36）。
- `verifyToken()` 入面 `if (!entry) return false`，所以 **「entry 唔存在」會 log 成
  「token mismatch」** — 訊息誤導，害我先追錯方向。

**建議修法**：`tmuxKillSession()` 喺 `kill-session` 之前先攞 `#{pane_pid}`，
kill 完再 `kill -9` 返個 process tree；或者 `kill-session` 之後 `pkill -P <tmux-server>`
掃埋。要 idempotent（殺一個已經冇咗嘅 pid 係 no-op）。

## Bug 2 — frozen spinner 呃到 sweep 永遠唔 recycle

```
[broker/sessions] sweep: lane workspace:cf7a1de8f12b SLA breach but pane shows
active work (✶ Germinating… (4m 11s · ↓ 5.9k tokens · thought for 2s)); deferring recycle
```

**逐個字一模一樣**，喺 21:32:18 / 21:32:48 / 21:37:18 / 21:37:48 重複咗成六個鐘。

實際 pane 內容：

```
14  ⎿  Waiting…                                    <- Bash tool call 冇返過嚟
16  ✶ Germinating… (4m 11s · ↓ 5.9k tokens …)      <- 凍結咗嘅 spinner
21  ❯                                              <- 空 prompt
```

條 lane 由 15:40 卡死喺一個 `Bash(...)` tool call。**Spinner 唔郁 = 死咗**，
但 sweep 淨係 check「有冇 spinner」，唔 check「spinner 有冇變」，
所以每 30 秒 defer 一次 recycle，永遠唔會救。

**建議修法**：`pane shows active work` 呢個 defer 要記住上一 tick 嘅 spinner 字串，
**連續 N tick 完全相同就當 wedged**，照 recycle。Spinner 個 elapsed counter 每秒都會
行，所以「字串一樣」係一個好可靠嘅 frozen 判據 — 唔使加新 timer，只需要一個
`lastSpinnerText` per lane。呢個係 reliability-core，改咗會影響成個 fleet 嘅 recycle
語意，所以要 Benjamin 拍板先做。

## 當場做咗嘅補救（iMac）

1. `kill -9` 兩隻行咗 6h28m 嘅孤兒 `claude`（19538 / 19749）→ mismatch loop
   **35 秒內由 ~7 行變 0 行**，實測。
2. Recycle 兩條 frozen-spinner lane（kill 之前再抽樣兩次確認 spinner 真係唔郁）。
3. 清埋 `kill-session` 新漏低嘅 38177 / 38453。
4. 收工狀態：3 個 pane、3 個 `claude`、0 孤兒、0 mismatch。

## 順手見到、未跟

`onReply for workspace:674c31680275 failed: chat_id 1408826409029304473 not allowlisted`
（15:51）— 條 lane 答咗但個 chat 唔喺 iMac 嘅 allowlist，個覆冇送出去。
同上面兩個 bug 無關，另外處理。
