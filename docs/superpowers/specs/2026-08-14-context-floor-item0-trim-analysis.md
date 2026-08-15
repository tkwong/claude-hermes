# Item 0 — global CLAUDE.md chain + MEMORY.md 剪裁分析

**日期**：2026-08-14
**Workstream**：hermes per-lane context 起步價 reduction（memory: `hermes-context-floor-reduction`）
**狀態**：**analysis only — 未執行，未獲批准**。Item 0 從來未被明文要求過，所以呢份嘢淨係報告，冇改過任何 file。
**執行者**：`general-purpose` subagent，read-only（明文禁止 Edit/Write），讀晒 10 個 file。

Item 1（MCP 按需載入）同 item 2（thrash 偵測）唔喺呢份 doc 入面 —— 嗰兩樣 delegate 咗去 Discord thread `1537454228774322217`。

---

## 一、三個量度上嘅修正

之前記喺 memory 嘅 baseline 數字有錯，呢度更正：

1. **漏咗 `USER.md`。** `~/.claude/CLAUDE.md` 有 **8** 個 `@` import，唔係 7 個。舊嗰個 28,603 B 啱啱好 = 「8 個 file 減咗 `USER.md`（4,242 B）」。
2. **兩個 file 呢個星期先大咗**：
   - `cantonese-output.md` 1,659 → **2,662**（+1,003，2026-08-14 加咗 Cyrillic 事故段）
   - `file-exchange.md` 7,474 → **8,326**（+852，2026-08-13 加咗 outbound EDEADLK 段）
3. **`MEMORY.md` 係 23,707 B**（42 行、38 個 pointer），唔係 19,193 / 19,800。

> **真實起步價 = 34,709 B（global）+ 23,707 B（index）= 58,416 B**，唔係之前估嘅 ~48 KB。
> 生長速度大約 **每星期 1–2 KB**。

---

## 二、主表

| file | 現時 byte | 建議後 byte | 慳幾多 | 具體點做 |
|---|---:|---:|---:|---|
| `CLAUDE.md` | 137 | 137 | 0 | 淨係 8 行 import，冇嘢剪。 |
| `USER.md` | 4,242 | ~2,600 | **~1,640** | 剪 **rationale**：開頭 precedence + "Maintaining it" 兩段（~900 B）壓成一行 —— 呢兩段只喺**改呢個 file 嘅時候**先用到，但每 turn 都食；career 敘述（Google Partner Academy / Inspire Synergy / Syniverse Aug 2005 / TSSSU 2020 / Cyberport 2021 / "~21 years, ~12 founder"）壓成一行密資料；"Verify before concluding" 嗰段（~340 B）壓到 ~150 B。**唔郁**：doctorate 全部字眼（連 MOM wording「唔准 correct」）、3 個 email、timezone、Cantonese 規則、autonomy、machines 段。 |
| `RTK.md` | 964 | ~380 | **~580** | 剪 "Installation Verification" 三條 command（~180 B）同 name-collision 警告（~130 B）—— 一次性 troubleshooting，`rtk-grep-shell-traps` memory 已經有位放；剪最後 "Refer to CLAUDE.md for full command reference"（循環 pointer，指返自己）。**留**：4 條 meta command + 「hook 會自動改寫，agent 唔使自己打 rtk」。 |
| `llm-wiki-pointer.md` | 1,950 | ~700 | **~1,250** | 剪 huskydata-io ↔ nextbuzz 邊界嗰段（~430 B —— project-scope 事實，應該喺嗰兩個 project 自己嘅 memory）；剪 entity page / raw session transcript / hosted site 三個 entry point（~350 B，agent 實際上唔會開 CF Access 個網）；剪 Karpathy 出處。**留**：`wiki/projects/<slug>.md` 個 path、slug list、「stale 就講出嚟」、「唔好重複內容，cite path」。⚠️ 呢個 file 故意冇 copy 落 mini，mini 嗰邊本身已經係 0。 |
| `cantonese-output.md` | 2,662 | ~1,450 | **~1,210** | 剪成個 `## Why` section：4 個 failure mode 嘅 bullet（其實只係將 rule 1/2/4 講多次）+ 兩段事故敘述（2026-05-08 opus-4-7 個 jsonl path、2026-08-14 Cyrillic 事故連 sampling 機制解釋，合共 ~1,000 B）→ 搬去一個 memory file，正文只留一句 "both failure modes observed live"。**一隻字都唔准郁**：成條 particle 對照表（唔 not 不 / 啱 not 對 / 嘅 not 的 / 哋 not 們 / 嗰 not 那 / 咁 not 這麼 / 喺 not 在 / 嚟 not 來 + 噉咩嘢喎㗎啩啫添）、熚 U+719A / 燵 U+71F5 兩個 codepoint、bracket-English fallback、no-foreign-script、self-check。 |
| `browser-routing.md` | 9,984 | ~3,200 | **~6,780** | **最大單一 win。**<br>① 成個 safari-mcp 區（permissions 5 步 + Agent-profile guard + 逐個 tool 名嘅 mutating / read-only list）= **~3,300 B**，但個 tool 由 2026-07-17 起就 `✘ Failed to connect` —— 全部搬去 memory，正文只留 **兩行 stub**：「safari-mcp 死咗；只有用家講明 "in Safari" 先用；任何 mutating call 之前必須確認 profile = `Agent`，見到任何已 login 嘅私人 domain 即刻 abort + 問人」。<br>② "Tool surface (2026-07-17)" 版本清單（~700 B）—— 會過時嘅 inventory，搬走。<br>③ Fallback-chain ASCII 圖（~300 B）+ Anti-patterns 6 條（~800 B）—— 6 條入面 5 條係前面規則嘅覆述，壓成 2 條真正新嘅。<br>④ browser-pool 賣點描述（magic link 壽命 / X11 event / 6 pod / 22 個 tool 逐個列）~600 B 壓成一句。<br>**唔准郁**：Rule 0 全文、「唔准話『我 login 唔到』就收工，要 escalate」、`MAX_LEASES_PER_TOKEN=1` + 一定要 `browser_release`（唔記得就 429 封死自己）、no-Tailscale、DATA vs INTERACT 個表。 |
| `secrets-hygiene.md` | 2,435 | ~1,450 | **~985** | 剪開頭事故（2026-06-12 Discord 漏 `RUNNINGHUB_API_KEY`，~250 B）同成個 "Enforcement" 段（~460 B —— 講一個 warn-only hook，agent 根本冇嘢可以做）；"What to do instead" 4 個 bullet 嘅解釋句壓短。**唔准郁**：「Never paste a raw secret into chat」原句、secret 嘅定義 list、keychain 兩條 command、「漏咗就當已洩漏，要 rotate」。 |
| `email-etiquette.md` | 4,009 | ~2,600 | **~1,410** | 剪開頭 WorkPass 投訴敘述（~330 B）、§6 開頭 "Feedback from real use" 前言（~200 B）、每條規則入面嘅「點解」子句（Spark 會 re-serialise / plain text 變一嚿 / Outlook ConversationIndex 解釋）~400 B → 每條留一個 ≤10 字嘅後果 clause。**唔准郁**：threading 三兄弟 `thread_id` / `in_reply_to` / `references` + subject 規則、`body_format="html"`、`gmail_quote` 嗰段 HTML template（literal template = operational）、reply-all default、subject byte-identical、`~/.workspace-mcp/attachments/` staging、邊個 account 有 send 權。 |
| `file-exchange.md` | 8,326 | ~3,300 | **~5,030** | 第二大 win，個 file 有 **~60% 係 rationale**。剪：① 7 行 attempt matrix（cat/md5/dd/cp/python/mdimport/fileproviderctl 全部 EDEADLK）~400 B → 一句「所有 ordinary read path 都 EDEADLK」；② File Provider / LaunchServices / TCC 機制解釋 ~700 B；③ 帶日期同秒數嘅驗證敘述（「~6s at du 0B … materialised in 2s」）~500 B；④ 「Corrected 2026-08-12, superseding the earlier wait-a-few-seconds guidance」呢類 supersession 史 ~200 B；⑤ Finder "Make Available Offline" 試過冇用 ~200 B；⑥ 教 Benjamin 開 Full Disk Access 嘅 3 個路徑（agent 做唔到）~300 B；⑦ File Request 例子 filename block ~250 B → 一句「預咗有空格 / CJK / `Name - ` 前綴，path 一定要 quote」。<br>**一個字都唔准郁**：`~/.claude/bin/dbx-fetch "<path>"`、`du -h` 0B 診斷、兩個 errno 嘅分辨（`Operation not permitted` = TCC/mini；`Resource deadlock avoided` + du 0B = placeholder）、`rm -f "<dest>" && cp` overwrite 解法、`ls -lt` 睇 inbox、「喺 mini 唔准報 inbox 空」、「Dropbox 只喺 Air + mini 存在」。 |
| **global 小計** | **34,709** | **~15,817** | **~18,890（54%）** | |
| `MEMORY.md` | 23,707 | ~7,100 | **~16,600（70%）** | 見下面專節 |
| **總計** | **58,416** | **~22,900** | **~35,500（61%）** | 約 **10–11k token**，每 session × 每次 compact |

---

## 三、`MEMORY.md` 格式建議

**核心問題**：個 index 而家做緊 delivery，唔係做 routing。抽查證實 `idle-context-relief-build.md` 個 YAML frontmatter `description` 已經係同一段內容 —— 所以 index 嗰行係**第三份 copy**（child file 正文 / frontmatter description / index line）。Child file 係 on-demand load，index 每個 turn 都食。

**建議格式（每行一個 pointer，≤200 byte）**：

```
- [Title](file.md) — <一句：呢個 file 解邊一類問題> + <你會 search 嘅 hook word>
```

⚠️ **用 byte 做上限，唔好用「120 字元」**。實測 `MEMORY.md` 平均 1.11 B/char，廣東話重嘅行去到 **1.49 B/char**（CJK 一個字 3 byte）。用字元做上限，一行純中文可以偷偷去到 360 B。**200 B ≈ 200 個英文字元 ≈ 70 個中文字。**

**Hook word 一定要留** —— error string 同 identifier 先係真正嘅檢索 key，而且好平：`EDEADLK`、`429 token_quota_exceeded`、`Resource deadlock avoided`、commit sha、`parseContextPct`。剪走敘述可以，剪走 hook word 就搵唔返個 file。

### 最抵剪嘅 12 行（佔成個 index 53%）

| 行 | pointer | 現時 byte |
|---:|---|---:|
| 7 | Mini fleet settings.json API-key shadow | 1,611 |
| 37 | Idle context-relief build | 1,604 |
| 22 | Telegram broker re-apply branch | 1,097 |
| 6 | Fleet lane cutover procedure | 1,057 |
| 18 | Hermes stabilization campaign | 958 |
| 5 | Next Ads WhatsApp Baileys throttle | 935 |
| 39 | Hermes context floor reduction | 921 |
| 3 | Global USER.md is authoritative | 909 |
| 24 | Claude Tag (Anthropic) | 904 |
| 4 | Cross-machine lane delegation | 902 |
| 25 | Broker reply-SLA recycles build lane | 863 |
| 33 | Ghost-answer SLA loop | 788 |
| | **小計** | **12,549** |

淨係將呢 12 行剪到 200 B、**其餘 26 行完全唔郁**，已經慳 **~10,150 B**。呢個係「最平嘅 80%」，值得先做呢一步再睇。

**冇 remove 任何 pointer** —— 38 個全部保留，只係縮短描述。

**唯一建議加嘅嘢**：`broker-dm-lane-runs-in-state-dir.md`（5,979 B）喺 index 度**冇 pointer**，即係永遠搵唔到。加返一行約 150 B。

---

## 四、Risk note

**先講清楚個分野**：上面全部建議都係壓縮**寫法** —— 剪日期、事故經過、實測秒數、機制解釋、覆述、過時 inventory。**冇一條 operational rule 被建議刪走**。每個 file 都明文列咗「唔准郁」清單：secrets 嘅 never-paste、file-exchange 嘅 `dbx-fetch` / EDEADLK / `open -g -j` 路徑、cantonese 嘅 particle 對照表同 rare-CJK codepoint、browser Rule 0、email 嘅 threading 三兄弟 —— 全部原封不動。safari Agent-profile guard 都係**保留規則、只搬走逐個 tool 名嘅清單**。

會令行為變差嘅地方，由高風險到低：

1. **Rationale 本身有 compliance 價值（中高風險）。** 一條淨規則（「先行 dbx-fetch」）嘅遵守率，低過一條有後果嘅規則（「唔係你會將一個好 file 報成 corrupt」）。最敏感係 `file-exchange.md` 同 `cantonese-output.md` —— model 需要知道自己**點樣**衰，唔淨係知唔准。緩解：每條規則留一個 ≤10 字嘅後果 clause，只剪帶日期嘅事故敘述。**信心度：中高**（判斷，唔係實測，冇做過 A/B）。
2. **搬走嘅嘢靠 pointer 先搵得返（中風險）。** 呢點同 `MEMORY.md` 嘅壓縮**直接對沖**：index 剪得太狠，搬落去嘅 rationale 就變咗死檔。緩解 = 上面嘅 hook word 規則。**兩件事要一齊做，唔好分開做。** 信心度：高（機制問題，唔係口味）。
3. **safari-mcp guard（單一最大切割 ~3.3 KB）。** 如果 safari-mcp 復活而 guard 只剩喺 memory，agent 有機會直接開 Benjamin 有 login 嘅日常 profile 去 click 嘢 —— 後果係真嘅（刪 email / merge 錯 PR）。緩解：**trigger 一定要留喺 global**（「mutating call 前確認 profile = Agent，見到私人 domain 即 abort」），只搬走 tool 名清單同 permission 教學。信心度：高，**但前提係個 stub 真係寫咗 trigger** —— 實作嗰陣連 trigger 都剪埋就變高風險。
4. **`USER.md` 履歷（中低風險）。** 學位 / 公司 / 年份唔好搬去 memory：如果 lane 幫手寫 CV 或者 immigration 文件而 recall 唔到，就會去問 Benjamin，而 `USER.md` 明文寫住 doctorate 唔准問。緩解：facts 全留，只壓成密行、剪連接語。信心度：高。
5. **兩部機會靜靜哋分叉（高機率、已發生過）。** global CLAUDE.md 係 per-machine，memory `global-user-md-authoritative` 已經記低呢個根因。改完一定要兩部機一齊 apply + `md5` 對數，否則 mini 靜雞雞繼續行肥版。
6. **睇唔到即時效果（唔係風險，係預期）。** `@` import 喺 open session 先 resolve —— 行緊嘅 lane 要 respawn 之後先食到瘦版。唔好因為改完個數字冇即刻跌就以為冇效。
7. **會反彈。** 兩個 file 呢個星期先各自大咗 ~1 KB。冇 per-file byte budget 就一個月發返肥。建議連同改動一齊定 budget（例如 global 全部加埋 ≤16 KB、`MEMORY.md` ≤8 KB），而且喺 file 頂寫低個數。

---

## 五、排優先次序

呢個 exercise 慳 ~10–11k token。但 memory `hermes-context-floor-reduction` 已經實測 **`--strict-mcp-config` 單獨用可以將 56 個 MCP tool 變 0** —— 嗰個 lever 大過呢度全部加埋。唔喺 item 0 scope 入面（係 item 1），但排先後嗰陣值得一齊睇。

建議次序：

1. **Item 1**（`--strict-mcp-config`，已 delegate）—— 最大 lever
2. **`MEMORY.md` 12 行**（~10 KB，風險最低，唔郁任何 pointer）
3. **`browser-routing.md` safari 區 + `file-exchange.md`**（~11.8 KB，但要小心 risk note 第 1、3 點）
4. 其餘 global file 嘅 rationale 壓縮（~7 KB）
