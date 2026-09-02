# `onReply … not allowlisted` — 查完，三個唔同嘅原因（2026/08/28, Air）

queue file 入面嗰個 Pending item 猜咗三個 hypothesis（a 攞錯 chat_id / b cross-machine /
c allowlist 漏咗）。**(c) 錯，(b) 錯，(a) 啱但唔止一種。** 個 allowlist 每一 case 都做啱嘢
—— 冇一個係 gate 出事。

## 個 gate 有兩條唔同嘅 error line（唔好撈埋）

`src/commands/discord.ts` → `assertBrokerEgressAllowed()`：

| line | message | 意思 |
|---|---|---|
| `:1037` | `not allowlisted (no channelDirectories/listenChannels/thread-parent/DM/trigger match)` | **完全 match 唔到** — 個 id 根本唔係一個識得嘅 channel |
| `:1041` | `not allowlisted for session X (owners Y)` | match 到，但**唔係呢條 lane 揸**嗰個 channel |

之前一直當佢哋係同一件事，所以查極都唔埋岸。

## 三個原因

### 1 · lane 攞咗 `message_id` 當 `chat_id`（`:1037`，Air 3 次）— 已證實

三個 id 問 Discord API 全部 `Unknown Channel (10003)`，但 snowflake decode 出嚟嘅
時間好正常。攞 8:58 PM 嗰單對數：

- log 有個 inbound：`[8:57:21 PM] Discord drfalcon5514: "講多次W 係乜。基本file 唔會離開佢部機。"`
- 失敗嘅 id `1541431221366562948` decode = **2026-08-24 20:57:21**，同上面秒數一樣
- `inbox.db` 查實：呢個 id 係 `discord_msg_id`（seq 1875），session
  `thread:discord:1541279040906989629`，真 `chat_id` = `1541279040906989629`

即係條 lane 由個 `<channel>` frame 攞錯咗隔離嗰個欄位。兩個都係 snowflake，形狀
一模一樣，肉眼分唔到 —— 呢個係 frame 設計嘅陷阱，唔係 bug in the gate。

### 2 · cross-thread reply（`:1041`，Air 3 次 / iMac 3 次）

例：lane `thread:discord:1524589251868492027` 想覆入 `1537457029554110525`，
而嗰個 id 係一條**真、active** 嘅 thread（`'Telegram 可以download file. 另一個做到一半 你pickup'`，
parent `1514102812953415680`）。即係 A thread 想出聲落 B thread —— gate 攔啱。

### 3 · archived thread（rotated log 2 次）

`1516066597968810078` = 真 thread `'telegram_implementation'`，但 **`archived: True`**。
`knownThreads`（`discord.ts:184`）係 boot 時由 GUILD_CREATE 填，**archived thread 唔會出現**，
所以 `isThread:false` → 連 thread-parent 條路都行唔到，就算條 lane 真係揸住佢都覆唔到。
呢個係三個入面**唯一一個真正嘅 gap**。

## 「條 row close 唔到 → 之後被 SLA recycle」—— 未成立

- seq 1875 個 `state` = **`answered`**，即係嗰次最終都覆到（lane retry / 之後再出聲）。
- 全個 inbox 而家 55 條 `delivered` 但過咗一個鐘未答嘅 row，**全部係 2026/06 嘅舊 backlog**
  （最新一條 2026/08/13），冇一條對得上呢啲 failure。

所以 queue 嗰句「大機會被 recycle」係**推測，未見過真實例**。真傷害係：嗰一刻用戶收唔到
嗰個答案，之後靠 lane 自己再試。

## 條 lane 收到啲乜

`src/broker/ipc.ts:841-848` 將任何 `/allowlist/i` error 壓成一句
`reply_ack {ok:false, error:"chat_id not allowlisted"}` —— **細節冇傳落去**。條 lane 淨係知
「唔畀」，唔知係自己攞錯咗個 id、定係唔係佢揸。所以佢冇嘢可以自己修正。

## 建議（cheap，由平到貴）

1. **令個 error 自我診斷**（推薦，最抵）：refuse 之前，攞個 chat_id 去 `inbox.discord_msg_id`
   查一查；中咗就講「呢個似係 message_id，你想要嘅 chat_id 係 `<X>`」，並且**連呢句一齊
   傳返落 `reply_ack`**（而家淨係 log 到 daemon.log）。條 lane 收到就識 retry。
   —— 直接殺原因 1（Air 6 次入面佔一半）。
2. **archived thread**：`knownThreads` miss 嘅時候，fallback 去問一次 Discord API
   `GET /channels/<id>`，係 thread 就攞 `parent_id` 入 cache。殺原因 3。
3. 原因 2 唔使郁 —— gate 攔啱，係 lane 邏輯問題。

未做任何嘢：冇改 code、冇改 queue file、冇寫 memory。等 Benjamin 話。
