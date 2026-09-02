# recall_memory 搵唔到嘢 — backfill + 接寫入 + trigram

2026/08/25 · MacBook Air · branch `feat/broker-poc` · **未 deploy**

---

## 0 · 一句話

三步全部寫完、測完，backfill **已經真係行咗**（1752 行入咗 17 條 lane，idempotent 驗過）。
Step 2（接寫入）同 step 3（trigram）嘅 code 喺 disk 度但 **daemon 未食** —— 等你講聲先 restart。

---

## 1 · 原本壞喺邊

兩本 log，只有一本搵得到：

| 本 log | 邊個寫 | 入面有咩 | recall 搵唔搵到 |
|---|---|---|---|
| daemon `inbox.db` → `inbox` + `message_log` | broker | 全部歷史 | ❌ 從來冇 index |
| per-lane `state.db` → `messages` + `messages_fts` | **淨係 `runner.ts`** | 空 | ✅ recall 就係查呢度 |

Broker lane 唔行 `runner.ts` 個 metered path，所以每條 lane 嘅 `messages` 都係 **0 行**（17 條全部驗過）。

### 兩處同 brief 唔同（實測）

1. **`message_log` 完全冇 Discord inbound。** 實際分佈：`discord|out|1252`、`telegram|in|2`、`telegram|out|2`。
   只 replay `message_log` 就會 backfill 咗我哋自己嘅答案、一句用戶嘅嘢都冇。
   用戶果邊要由 **`inbox` table** 攞（725 行），而 `inbox.meta_json.cwd` 啱好就係 routing 要用嗰個 cwd。
2. **daemon cwd 唔係 memory 寫嗰個。** `hermes-daemon-deployment` memory 寫住 `~/Projects/claudehermes`，
   但 Air 上面 plist 個 `WorkingDirectory` 係 **`~/Projects/claude-hermes/runtime`**（舊個 dir 已經冇咗）。
   Memory 要更新。

---

## 2 · 個真決定：逐個 cwd 分開 vs 全部倒入 daemon DB

### 揀咗 A（逐個 cwd 分開）—— 而且係唯一唔會令 isolation 差咗嘅做法

`recall_memory` 係用 **caller lane 自己個 cwd** 開 `state.db`。所以：

- **B（全部入 daemon DB）**：對任何一條有 mapping 嘅 lane **零幫助** —— 佢哋根本唔會開 daemon 果個 DB。
  同時 daemon state dir 嗰條 lane（同埋所有冇 per-chat cwd mapping 嘅 DM lane，見 `broker-dm-lane-runs-in-state-dir`）
  會攞到一個 **全 channel 可搜尋 index**：finance、legal、investor-relations 一次過。
  即係「幫唔到人，但送咗個 cross-channel 索引畀最唔應該有嘅嗰條 lane」。
- **A（逐個分開）**：每條 lane 只搵到自己嗰啲。實測完 `sessions.workspace` —— 每個 DB 得一個 workspace，冇撈埋。

**Trade-off（老實講）**：A 揀唔到 cwd 嗰啲行就會 **冇人要**（229 行，下面）。
B 就冇呢個問題，但代價係 isolation。既然你明講「唔好令呢個 isolation gap 差咗」，寧願蝕行數。

呢個 policy 已經寫死埋落 code 度，唔係靠 script 自律：
`mirrorMessage` 遇到冇 cwd 就 return `"skipped"`（**唔會** fallback 去 `process.cwd()`），有 test 釘住。

### cwd 由邊度嚟（全部係「證明」，唔係「估」）

1. `inbox.meta_json.cwd` —— broker 當時真係喺邊度開條 lane，最權威。
2. `workspace:<sha256(cwd)[:12]>` **反查**。sha256 夾中就係佢，冇得估錯。
   除咗 settings 入面 11 個 configured dir，仲會掃埋佢哋 sibling —— 因為好多 lane 嘅 dir 根本冇寫入 `channelDirectories`。
   單靠呢一招多執返 **80 行**（`finance` 54、`investor-relations` 25、`digitalinstitute` 1）。

`broker-sessions.json` 試過，**冇額外 gain**（得 6 條 live lane，全部已經由 #1 覆蓋）。

---

## 3 · Backfill 結果（已執行）

```
1752 rows across 17 lanes        (總共 1981 行 → 88.4%)
infra 727 · claude-hermes 615 · Projects 75 · sg-employment-pass 70
finance 54 · browser-pool 53 · investor-relations 48 · husky 37 · …
```

再行一次：`inserted 0, already present 1752` —— **idempotent 實測過**。
靠 migration `007_message_origin.sql`：`(origin, origin_id)` partial unique index，
唔係靠 script 自己記住做過。live-path 嘅行兩欄都係 NULL，唔受影響。

### 229 行執唔返

- **222 行 / 17 條死咗嘅 thread**。`thread:discord:<id>` 嘅 parent channel 只活喺 in-memory `knownThreads` map，
  冇 persist；而 `message_log.chat_id` 存嘅係 **thread id 唔係 parent id**（查過），所以 offline 冇得推。
  想執返就要拎 bot token 去 `GET /channels/{id}` 攞 `parent_id`。**建議唔好而家做** —— 全部係死 thread，
  value 低，仲要為咗一次性 script 拉多個 Discord API dependency 入嚟。要嘅話再開一 pass。
- **7 行 → `workspace:cd582b66cbda`** = `~/Projects/claudehermes`，即係搬屋之前嗰個 daemon cwd，個 dir 已經冇咗。
  冇 backfill（唔想為咗 7 行重新起返個死 dir）。

### Backup（改真數據之前）

```
~/Projects/claude-hermes/runtime/.claude/hermes/backup-20260825-backfill/
  inbox.db              (2.9M)
  daemon-state.db       (2.6M)
  lanes/_Users_benjaminwong_Projects_*.db   ← 15 個 target lane 逐個一份
```

用 `sqlite3 .backup` 唔用 `cp`：呢啲 DB 開住 WAL，`inbox.db-wal` 當時有 1.2M 未 checkpoint，
淨係 `cp` 個 `.db` 會靜靜蝕咗嗰橛。

---

## 4 · Step 2 — 接返寫入（code 完成，未 deploy）

Backfill 只係追返舊數，唔接寫入嘅話聽日又斷。兩個 call site：

- **入**：`src/broker/ipc.ts` `sendInboundImpl()`，擺喺 `if (!rec.inserted) return rec;` **之後** ——
  gateway resume 重發唔會出雙份。
- **出**：`src/commands/start.ts` `onReply()`，`logMessage()` 隔籬。`logMessage` 而家 return 個 row id 做 provenance。

兩邊都係 `void mirrorMessage(...)` —— fire-and-forget，mirror 死都唔可以拖慢或者搞跌 egress。
同一條 message 就算 live 寫過、之後再 backfill 一次，都係 collapse 成一行（同一個 `(origin, origin_id)`）。

入嗰邊存 `meta.raw`（乾淨原文），唔係 `[Discord from …]` 個 wrapper —— 唔想 recall snippet 全部係 scaffolding。

---

## 5 · Step 3 — trigram，同埋 2 個字嘅答案

`006_messages_trigram.sql` 重起 `messages_fts` 用 `tokenize='trigram'`。
原因：`unicode61` 會將一串連住嘅漢字當成 **一個 token**，即係成句嘢淨係得一個詞，粵文搜尋等於冇。

**你問嘅嘢，直接答：trigram 硬性要 ≥3 個字符。2 字 query 喺 FTS 度真係 0 結果，冇得拗。**
實測：`MATCH "重啟"` → 0；`MATCH "咗一隻"` → 有。

所以 `search()` 改成兩條路（`src/state/repos/messages.ts`）：

| Query 長度 | 行邊條路 |
|---|---|
| ≥ 3 字符 | `messages_fts MATCH`（trigram） |
| ≤ 2 字符 | `LIKE ... ESCAPE '\'` 掃 + 自製 snippet（模仿 `snippet(…,'[',']','…',16)`） |

擺喺 `search()` 入面，所以 `searchMessages` 同 `searchWithScoring` 兩邊一齊受惠。

**喺真 DB 上面驗過**（`claude-hermes` lane，615 行）：

```
tokenize='trigram'
2ch  "重啟"          ->  20 hits     ← LIKE fallback
2ch  "係咪"          ->  17 hits     ← LIKE fallback
3ch  "咗一隻"         ->   2 hits     ← trigram
6ch  "orphan"       ->  10 hits
13ch "recall_memory"->   5 hits
```

代價講明：2 字 query 行嘅係 full scan，冇 index。以每條 lane 幾百到千幾行嚟講唔痛。

---

## 6 · Test

- `bun test src` → **1901 pass / 0 fail**（118 files；基準 1852，新增 49）
- `bunx tsc --noEmit` → exit 0
- 新 test file：`messages-cjk-search.test.ts` 11、`backfill-messages.test.ts` 26、
  `message-mirror.test.ts` 8、`ipc.message-mirror.test.ts` 3、`inbox.test.ts` +1
- 全部 TDD：每個都係先寫 test、睇住佢紅、先寫 code。
  中途有一個 test 一開波就綠（查嘅係 test 自己個 in-memory db，而 `mirrorMessage` 根本唔會掂）——
  冇 patch 個 assertion，改咗設計：`mirrorMessage` 而家 return `"mirrored" | "skipped" | "failed"`，
  測真行為，順手畀返 caller 有用嘅嘢。

---

## 7 · 未 deploy — 你講聲先

Daemon 仲行緊舊 code。已經改咗嘅係 **DB**（migration 006/007 + 1752 行），舊 code 食得落：
migration runner 冇 future-version guard（查過 `bootstrap.ts`），新 column nullable，
舊 `search()` 撞到 trigram 唔會 crash（只係短 query 冇結果 —— 即係同而家一樣）。

要 deploy 嘅係 step 2 個接寫入，即係 restart。建議：

1. 我寫個 anchor-based idempotent applier 擺去 `~/.claude/hermes-patches/20260825-message-search/`
   （唔用 `git pull` / `git apply` —— 三部機 `src/commands/discord.ts` 各有唔同 WIP）
2. 04:35 HKT maintenance window 落，一次 `launchctl kickstart -k`
3. mini / iMac 各自要行一次自己嘅 backfill（佢哋有自己嘅 `inbox.db`）

**等你 go 先郁。**

---

# 附錄 A · 2026/08/26 —— fts5 implicit-AND（follow-up）

Step 1–3 落咗之後，`recall_memory` 搵得返嘢；但**用成句嘢問就一定零 hit**。

## A.1 點揾到

我自己試 recall 嗰陣，一條長 query 零 hit。冇當佢壞——行咗一個 control：

```
sqlite3 …/state.db "SELECT … messages_fts MATCH 'picker'"   →  10 row
recall_memory("picker")                                     →   5 hit（2026-08-22）
```

corpus 有嘢，單字搵到，成句搵唔到 ⇒ 問題喺 query 拼法，唔喺 index。

**真因**：fts5 對「空格分開嘅 bare term」係 **implicit AND**。
`"peek slash command picker"` 要一條 message 同時有齊四個字先中——實際上一條都冇。
`toFtsMatchQuery`（`src/memory/scoring.ts:58`）淨係喺見到 fts5 operator 字元先加引號，
所以一條冇 operator 嘅多字 query 原封不動噉入去，正正踩中。

## A.2 決定：修 code，唔寫 doc

你問「要唔要寫清楚點用」。寫 doc 嘅話，每條 lane 每個 prompt 都要背住「唔好用成句、
要用單一 keyword」——一個要靠記性嘅 workaround。改 code 一次過，冇人需要記。
所以：**唔加 doc，修個 footgun**。

## A.3 改咗乜（`src/state/repos/messages.ts`）

**精準行先，唔中先放寬**：

1. 原句照行（AND）。有 hit 就 return —— **precision 冇犧牲**，兩個字都齊嗰條照樣排喺前。
2. 零 hit 先至重試 `"a" OR "b" OR "c"`。短過 `TRIGRAM_MIN_CHARS` 嘅 term 掉走：
   trigram index 唔到，留住只會白行。
3. 另一條獨立嘅路：query 本身 fts5 解唔到（`broker-poc` → `poc` 當咗 column →
   `no such column`）就當 literal phrase 重試。**repo layer 而家自己識擋**，
   唔再淨係靠 `recall_memory` 個 call site 預先 escape。

## A.4 Test

`src/state/repos/messages-multiterm-search.test.ts` —— 新，8 個 test，睇住佢哋 fail 先寫 code。

RED 嗰陣意外爆多咗一個 `SQLiteError: no such column: poc`，即係話 `search()` 本身
一路都唔 hyphen-safe，只不過 call site 幫佢遮住咗。順手一齊修（上面第 3 點）。

**`src/memory/scoring.test.ts` 我改咗** —— 要講清楚。嗰度有一句
`expect(() => search(db, "broker-poc")).toThrow(/no such column/)`，
係當初用嚟 characterise 呢個 bug 嘅。bug 冇咗，assertion 就過時；
已改成寫新 contract（raw query 返到 1 hit）。同一個 test 之後「escaped query 一樣中」
嗰段冇郁，所以 `toFtsMatchQuery` 仲係有 cover。

```
bun test src   →   1909 pass · 0 fail   （之前 1901）
```

## A.5 順帶答：agent 到底用唔用呢個 search？

用，但係 **pull 唔係 push** —— 有 code 為證：

- 自動注入 memory digest 嗰段（`buildRuntimeMemoryDigest`）淨係喺 `src/runner.ts:1032`，
  即係 metered path。**broker lane 永遠唔行嗰條路。**
- 所以 lane 要自己叫 `recall_memory`（`src/commands/start.ts:1459` 個 IPC handler）。
  佢係一個 **tool** 而唔係 system prompt，理由寫咗喺 handler 上面：
  `--append-system-prompt` 過唔到 `--resume`，但 tool description 永遠喺度。
- Availability 係全部 lane 都有：channel server 喺 MCP diet 之下都留低,
  而且 live `settings.json` 根本冇 `strictMcpConfig` 呢個 key（即係冇人 opt-in）。

Tool description 我**冇改**。佢已經有「Call this at the START of a turn whenever you
lack context」同「Pass a focused query」；本來想加嗰句「用單一 keyword 唔好用成句」，
而家 OR fallback 落咗就變咗廢話。嗰個 string 每個 prompt 都食 token，唔值得加噪音。
（而且佢喺 `~/.claude/plugins/cache/…/discord/0.0.4/server.ts`，repo 外面，要自己一個
三機 applier。）

## A.6 Deploy

Bundle：`~/.claude/hermes-patches/20260826-fts-or-fallback/`（`apply.py` + README）。
1 個新 file + 3 個 anchor edit，idempotent。

驗過：喺一個 pre-patch scratch tree 行 `--apply`，出嚟同我 working tree **byte-identical**，
再行一次全 SKIP。Anchor 對唔上會大聲 REFUSE 兼且乜都唔寫。

**仲未 deploy。** 等你 go，04:35 HKT window 落。

---

# 附錄 B · 2026/08/27 —— 點解揀呢個設計、同埋佢慢唔慢

## B.1 點解係「精準行先，唔中先放寬」

考慮過四個做法：

| 做法 | 點解唔揀 |
|---|---|
| **一律 OR** | 冇咗 precision。一條 message 齊晒四個字，同一條淨係中一個字，會撈埋一齊出。recall 本來就係要收窄，唔係要氾濫。 |
| **一律 phrase-quote 成句** | 變咗 exact substring，比 AND 仲嚴，更加零 hit。 |
| **改 `toFtsMatchQuery`（`scoring.ts`）** | 嗰個係**共用** escaper，第二啲 call site 都用緊；改咗佢個 semantics 就係改晒所有人。而且佢睇唔到「頭一次 query 返咗零 row」——retry 一定要見到結果先做得，所以只可以住喺 `search()` 入面。 |
| **轉 BM25 `ORDER BY rank`** | `messages` 係特登 `ORDER BY ts DESC`（recency）。recall 要嘅係「我哋最近講開嘅 X」，唔係「史上最夾嗰條」。轉 ranking 係另一個 product 決定，唔應該偷雞喺呢個 fix 入面做。 |

揀咗嘅形狀叫 **query relaxation / fallback ladder**：嚴格解讀做主路，**淨係喺佢交白卷嗰陣**先放寬。
代價只喺「本來就已經完全失敗」嗰個 case 度畀，成功嗰條路一秒都冇貴過。

## B.2 其他 search function 點 handle

**呢個 repo 入面**：得多一個 FTS search —— `searchSkills`（`src/skills/library.ts:173`）。
佢**乜都冇做**，raw query 直接掟入 MATCH：

```ts
"SELECT name, description, rank FROM skill_descriptions_fts WHERE skill_descriptions_fts MATCH ? ORDER BY rank LIMIT ?"
```

即係話佢有**同一個 implicit-AND 陷阱**，而且連 escape 都冇——`searchSkills(db, "broker-poc")`
會直接 throw `no such column: poc`。呢個係一個真嘅 sibling bug，我今次冇掂。
（佢用 `ORDER BY rank` 而唔係 `ts DESC`，所以放寬對佢傷害更細——OR 出嚟啲雜嘢會被 BM25 壓落底。
如果要修，同一招照搬得，大概再 30 行。）

**業界慣例**（即係「通常」點）：

- **SQLite FTS5** default = AND（就係我哋踩中嗰個）
- **Postgres** `plainto_tsquery` / `websearch_to_tsquery` = AND
- **Elasticsearch** `match` default = **OR**，靠 `minimum_should_match`（例如 `"70%"`）收返
- **Lucene** classic = OR
- **Google** = 實際上係 AND，搵唔到就自動掉走啲字再嚟過 —— 同我做嘅 relaxation 一模一樣

所以 AND-然後-放寬 唔係我發明，係主流生產做法。

## B.3 慢唔慢 —— 度過

真 `state.db` copy 一份出 `/tmp`，行真 `search()`，每個 case 30 次取平均。

| Case | 625 msg（真實） | 20,000 msg（32×） |
|---|---|---|
| A. AND 一次中，冇 retry | 0.20 ms | 1.11 ms |
| B. 普通常見單字（`daemon`） | 3.24 ms | 8.72 ms |
| C. 多字，AND 中 | 2.48 ms | 7.65 ms |
| **D. 多字，AND 唔中 → OR retry** | **0.14 ms** | **0.96 ms** |
| **E. 最壞：6 個常見字一齊唔中** | **0.74 ms** | **6.33 ms** |
| F. 解唔到 → phrase retry | 0.58 ms | 3.14 ms |
| G. LIKE path（2 字）—— **本來就已經接受咗嘅最壞情況** | 0.75 ms | 19.53 ms |

三個結論：

1. **Retry 淨係喺頭一 query 返零 row 嗰陣先行** —— 而「零 row」正正係 fts5 最平嘅結果
   （postings list 一 intersect 就即刻收工）。所以 retry 嘅前置成本近乎零。
2. **新嘅最壞情況（E, 6.33 ms）平過我哋本來已經接受嘅最壞情況（G, 19.53 ms）三倍**，
   亦都平過一條普通常見單字 query（B, 8.72 ms）。
3. 真正嘅成本 driver 係 `snippet()` × 返幾多 row，而個數畀 `LIMIT 20` 封咗頂 —— 唔係 OR。

而且 20,000 係一個假數 —— 全 fleet 最大條 lane 得 **1,752** row。真實 corpus 度到 **0.74 ms**。

**答案：唔會慢。**

---

# 附錄 C — 同一個 bug 搬去 `searchSkills`（2026/08/27）

附錄 B.2 講過:呢個 repo 有**兩個** FTS search,而第二個 `searchSkills`
(`src/skills/library.ts`) 一樣中晒兩個 fts5 陷阱,而且完全冇 handle 過。Benjamin
批咗「就咁做」,以下係做咗乜。

## C.1 · 修之前係點

```ts
export function searchSkills(db, query, opts = {}) {
  const limit = opts.limit ?? 20;
  return db.query(
    "SELECT name, description, rank FROM skill_descriptions_fts WHERE skill_descriptions_fts MATCH ? ORDER BY rank LIMIT ?",
  ).all(query, limit);
}
```

冇 escape、冇 fallback、冇 empty guard。實測兩個 failure:

| 叫法 | 之前 | 而家 |
|---|---|---|
| `searchSkills(db, "broker-poc")` | `SQLiteError: no such column: poc` | 1 hit |
| `searchSkills(db, "   ")` | `SQLiteError: fts5: syntax error near ""` | `[]` |
| `searchSkills(db, "peek picker")` (兩個字分別喺兩個 skill) | 0 hit | 揾到,`ORDER BY rank` 排好 |

## C.2 · 抽咗個 shared module 出嚟

修之前,`codePointLength` / `unquote` / `asPhrase` / `orRetryQuery` 係
`messages.ts` 入面嘅 private function。要搬去 `library.ts` 就唯有 copy —— 噉即係
種第二份會分叉嘅 code。所以先做咗個 REFACTOR:

- 新 file **`src/state/fts.ts`** —— 四個 helper,header doc 解釋兩個 fts5 陷阱同
  點解要有 `minTermChars`。
- `messages.ts` 改成 `import { … } from "../fts"`,原本嗰段 helper 換咗一行
  breadcrumb comment 指去新 file(唔係就咁刪走,免得下一個人揾唔到)。
- 行為零改動 —— refactor 之後 `messages` / `scoring` / `cjk` / `multiterm` 五個
  test file **69 pass / 0 fail**,同 refactor 之前一樣。

## C.3 · 兩邊唯一一個真差別:`minTermChars`

| | `search()` (messages) | `searchSkills()` |
|---|---|---|
| index | `messages_fts`,migration 006,**`tokenize='trigram'`** | `skill_descriptions_fts`,migration 003,**冇寫 `tokenize=`** ⇒ default **unicode61** |
| 短 term | 3 個 codepoint 以下**答唔到**,所以 `orRetryQuery(term, TRIGRAM_MIN_CHARS)` 會掟走佢哋,再落 `LIKE` path | unicode61 index 得到短 term,所以用 default `minTermChars = 1`,一個字都唔掉 |
| 排序 | `ORDER BY messages.ts DESC`(recall 要新嘅) | `ORDER BY rank`(BM25 —— OR 放寬之後啲雜嘅自然沉底) |

`searchSkills` 亦都**冇** LIKE fallback:呢度唔需要,unicode61 本身答到短 term。

## C.4 · TDD 紀錄

| 步 | 做咗乜 | 睇到嘅 fail |
|---|---|---|
| RED 1 | `src/state/fts.test.ts` 8 個 test | `Export named 'orRetryQuery' not found` |
| GREEN 1 | 寫 `src/state/fts.ts` | 8 pass |
| RED 1b | 加 4 個 `unquote` test | `Export named 'unquote' not found` |
| GREEN 1b | `unquote` 由 `messages.ts` 搬入 `fts.ts` | 12 pass |
| REFACTOR | `messages.ts` 改用 shared module | 69 pass / 0 fail,行為不變 |
| RED 2 | `src/skills/library-multiterm-search.test.ts` 6 個 test | **1 pass / 5 fail**,理由 `no such column: poc` + `fts5: syntax error near ""` |
| GREEN 2 | 改 `searchSkills` | 6 pass |

RED 2 嗰一條**一開始就 pass 嘅** test 係 “AND 揾到嘅時候,兩個字都中嗰個 skill
係唯一 hit” —— 即係舊有嘅 precision 行為,個 fix 唔准整爛佢。第一次行 RED 2 其實
fail 錯咗原因(fixture 個 description 唔夠 imperative verb,俾 `validateSkillManifest`
彈返),改好 9 句 description 之後先攞到真正嘅 RED。

全 suite:**1928 pass / 0 fail**(`bun test src`,41 秒)。

## C.5 · Deploy bundle(重新砌過)

`~/.claude/hermes-patches/20260826-fts-or-fallback` **已作廢** —— 佢入面啲 helper
係 inline 落 `messages.ts`,而家搬咗去 `fts.ts`,anchor 對唔上。已經 rename 做
`SUPERSEDED-20260826-fts-or-fallback`,唔好行佢。

新 bundle:**`~/.claude/hermes-patches/20260827-fts-or-fallback/`**

- 4 個新 file(sha256 guard):`fts.ts`、`fts.test.ts`、兩個 multiterm test。
- 6 個 anchor edit:`msg-import` / `msg-drop-helpers` / `msg-search-tail`
  (`messages.ts`)、`scoring-throw-assert`(`scoring.test.ts`)、
  `skill-import` / `skill-search`(`library.ts`)。

驗證(2026/08/27):

1. **Round-trip** —— 由三個 `.bak` 砌返個 pre-patch scratch tree,行 `--apply`,
   7 個 file 全部同 working tree **byte-identical**(`cmp`)。
2. **Idempotent** —— 再行一次,10 項全部 SKIP,零改動。
3. **Dry run 上 mini 同 iMac** —— 兩部機 **10/10 anchor 全中,零 REFUSE**。純
   dry run,佢哋個 checkout 一個 byte 都冇改過。

## C.6 · 未 deploy

Code 喺三部機嘅 `~/.claude/hermes-patches/` 度擺住,**一個 checkout 都未改**,
daemon 一律未 restart。hermes 淨係喺 daemon boot 先食 code,所以 deploy = restart,
而 restart 要等 **04:35 HKT maintenance window** + Benjamin 開聲。
