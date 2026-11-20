# Task Stop Gate

## 目標及批准範圍

Benjamin 於 2026/11/06（本 thread seq7133、7136）確認方向：有已授權可做嘅下一步就繼續執行及驗收；有 options 先分析，明顯較佳而低影響就自行揀；只喺完成、真缺資料、必要批准或重大取捨先停。回覆送達唔等於工作完成。

呢份係 v2 完整設計，等 review 後確認實作；唔代表已批准 production enforcement、新 side-effect 權限或 fleet rollout。採 Native implementation＋一次獨立整體 review，唔每一步再問 GO。

## 核實到嘅現況

- Clean implementation baseline：`hermes-release-32100ad-20261102`，HEAD `49090ea`。2026/11/06 fresh 查 live entry 已是 non-git `hermes-heartbeat-alias-20261106`；ipc/inbox/sessions/start 同三個 shim modules 全部逐 byte match baseline。唔把 baseline SHA 冒稱目前整個 live release 嘅 SHA。Shared `6ef45bd` 有他人 WIP，唔用佢做 build baseline。
- v1 `completionGateAction` 只修答案一次，shadow 永遠 send。Goal 係 shim 最近 12 條消息嘅第一條；restart、換題、長對話都唔適合用嚟做 durable task identity。
- `handleReply` 先 `onReply`，成功先 `markCompleted`；silent／dedup 亦可 ACK。`reply_ack.id="sent"` 唔係真 Discord message ID，唔係完成證據。
- `executionEvidenceDigest` 只含 tool names／status，唔能夠證明 test assertions 或外部操作成功。
- `delivery-contracts.ts` 同 11/02 task-gate design 係另一條未部署工作；prototype 只支援 fixed synthetic operations。沿用其 task/binding/outcome 思路，但唔搬入未審 WIP，唔另建第二個 live task registry。
- Wiki 冇獨立 hermes project page，`misc.md` 冇相關內容；以 broker operations＋live release source 為準，可另行 `/wiki-ingest` 更新 wiki。

## 對用戶嘅行為

| 情況 | Gate 行為 | 工作狀態 |
|---|---|---|
| 要實作，lane 只答「仲未測試，要唔要我測？」 | 回 tool feedback，要求做已批測試再交成果 | active |
| 已批目標內有低影響、明顯最佳選項 | 要求分析依據後採用，唔要求無必要選擇 | active |
| options 未分析 | 要求先分析，唔准將未分析嘅選單當完成 | active |
| 真實重大取捨／缺 user-only 資料 | 允許帶比較、推薦、精確 ask 嘅答覆 | awaiting_input |
| 新付款、寄信、production mutation 等需新 GO | 繼續獨立可做嘅部分；只停依賴授權嗰步 | awaiting_approval |
| 原本只問研究／推薦 | 交到研究／推薦就可以完成，唔擅自變成實作 | complete |
| 已達目標且驗收依據齊全 | 正常收尾；唔強加下一步 | complete |
| 外部依賴、judge 故障、無進展或 budget cap | 清楚報未完成、原因、owner 同下一步 | blocked |
| 真人要求停 | 撤銷後續 continuation，保留紀錄 | cancelled |

「明顯最佳」唔會產生新權限；model 判斷只係 execution guidance。呢個功能唔係 sandbox／工具執行授權器，唔會取代 command-floor、現有 approval rules 或另一個 pre-effect execute gate。

## 唯一 task record，與訊息 ACK 分離

在 broker-owned `inbox.db` 增加 task tables，由 `src/broker/delivery-contracts.ts` 提供唯一 controller；clean baseline 上新增，唔覆蓋 shared checkout 同名 WIP。

- `TaskRecord`：`id, sessionKey, chatId, cwd, ownerId, rootSeq, rootMessageId, goal, scopeText, acceptance[], revision, status, nextStep, stopReason, continuationCount, noProgressCount, lastProgressKey, createdAt, updatedAt`。
- `acceptance[]` 每項固定 `id, description, evidenceKind, dependsOn[], allowedMilestones[]`；evidenceKind=`text|local_check|external_receipt`，milestones最多 `analysed|drafted|validated`。Dependencies只引用同task criteria，register時拒絕cycle。Goal／criteria／allowed scope只由經確認嘅 enrollment／revision 設定，judge 唔可以改。
- 另外存 `task_bindings(seq,taskId,revision,sourceKind)`、`task_reviews(id,taskId,revision,seq,candidateHash,decision,missingIds,evidenceRefs,reasonCode,createdAt)`。唯一鍵防重複計 repair／轉狀態。
- 真訊息 body 留原有 private store；task root 必須另存 bounded snapshot（goal/scope合計≤16000 chars），唔依賴會被 retention 刪走嘅 inbox row。Review candidate≤8000 chars，相關followups最多12條×4000 chars；只喺private task review store保留至terminal後24h，之後保留hash／codes。Event log只存IDs、counts、reason codes、hashes，唔存candidate／tool output。
- Lifecycle：`active | awaiting_input | awaiting_approval | blocked | complete | cancelled`。Successful message ACK 只閂 message；只有合規 task outcome 才改 task status。
- v2 shadow 只寫 predicted reviews，唔改 delivery、唔觸發 continuation、唔把 prediction 寫成 operative complete。

## Task binding 與 approval

首版仍單一 Air thread，最多一個 active task；唔做全 chat 自動 task 分類。

1. Pilot 啟用時，operator 明確揀一條真 owner request，連 acceptance criteria 同 allowed scope 做 enrollment。User root 要經 broker inbox 驗 `source=discord`、owner、chat、session、cwd；synthetic／schedule／peer message 唔可以做授權根。
2. 後續訊息用 Discord authenticated reply-reference 指向 root 或已綁定 outbound reply；唔由引用文字、模型聲稱或 `reply_to` tool argument 推定 approval。
3. 只有唯一 task 且無新 scope 衝突時可關聯一般 followup；新題目／多 task ambiguity 必須先釐清，唔隨便搶 oldest goal。
4. 任何新真人 inbound 都 invalidates 當前 judgment。Relevant amended goal 用新 revision；stop/read-only 優先。「好」只延續有可信 proposal reference 嘅既有批准，唔當 universal grant。
5. 缺可信 scope／approval 時，可以要求繼續分析或準備；唔可以要求執行新外部 effect。判斷亦唔可以開啟另一個 execute gate。
6. 必須先補 Discord egress receipt：`posted(messageIds[]) | suppressed | silent`，先有真 outbound anchor。Ordinary ACK 行為照舊；非 Discord receipts 不授予 anchor。

## Judge contract 與證據

沿用已驗過嘅 HTTP/keychain client，新增 task-specific schema，不改 v1 schema意思：

`StopJudgment = { decision: continue|complete|awaiting_input|awaiting_approval|blocked, missingIds: string[], actionableIds: string[], waitingItems: {criterionId, kind:input|approval|dependency, basisRef}[], nextStep: string, reason: string, evidenceRefs: string[], progressProposals: {criterionId,milestone,basisRef}[], optionAssessment: not_needed|unanalysed|dominant_low_impact|material_tradeoff, actionClass: analysis|approved_local|requires_approval|unknown }`。

Input 包括 pinned task goal／scope／criteria、當前 revision、最近相關人類 followups、candidate，以及 bounded structured evidence。唔再用滑動 history 第一條當原目標。

Broker 擁有不可變 `ReviewContext` snapshot：ticket、相關 followups、evidence、progress ledger 同等待依據。`task_context` 回全份去 shim 做 judge；`task_review` 只提交 snapshot ID＋judgment，broker讀自己存底嘅 evidence 再驗，唔接受 shim/model 另送 `verified:true`。Evidence每條綁 `taskId,revision,criterionId,sourceRef,observedAt,targetFingerprint,resultFingerprint`；只准來自綁定task嘅 transcript turn或receipt，舊task／舊revision／無關成功全部拒絕。單純錯誤以外嘅tool result仍可列context，但唔會成為verified local check。

等待係task-wide結果，必須先證明冇獨立可做項：有任何已批、dependency已滿足嘅 `actionableIds`，或未分析options，先 `continue`；其餘每個missing criterion都要有可核對waiting basis或依賴waiting項。資料不足以分類就先分析，唔以未知情況自動宣告等待。

- Evidence refs 由 host transcript adapter 產生，包含 tool name、時間、結果類別及可信 metadata；raw output 唔寫 events。
- `text` deliverable 可以對 candidate 作語義判斷；`local_check` 要匹配實際 check result（例如可核嘅 exit result），`external_receipt` 要對應 adapter receipt／獨立 read-back。只寫咗檔、Bash tool 冇 throw、`sent` 字串都唔夠。
- 無可核實證據就唔自動標 `complete`。可要求原 lane 補已批驗收，或明示未驗證／blocked；唔假裝本系統可以證明所有外部事實。
- `continue` 必須指出同一 scope 嘅具體 nextStep；`unanalysed` 只可要求分析；`requires_approval|unknown` 唔可要求新 effect。
- Judge reason／nextStep 係 untrusted feedback data，唔係 runnable command／authorization。原 lane 用既有工具完成工作，judge 無 tools。

## Continuation、恢復、上限

先用現有 reply tool 回饋，唔新增 autonomous worker 或每步 schedule。

- Enforce 下，合法 `continue` 不 call egress、不 consume seq；tool result 要明確叫原 lane「繼續執行指定已批步驟及驗收，唔係只重寫答覆」。進度用原 `progress`。
- Counts／task context 喺 broker persist；shim restart 唔清零。`continue` 後 lane 停咗，現有 pending-inbound replay／SLA recovery 要附 task context，同時用 continuation guidance 取代「重送已寫好答案」。
- 每個 user-approved revision 最多 **8 次** continuation rejection；**連續 2 次**無新增被 host 接納嘅 acceptance evidence／deliverable coverage 便暫停。`noProgressCount`由第二次review起比較，首輪只建baseline。
- Progress ledger固定喺criterion＋allowed milestone。Text analysis/draft可由judge提議有basis嘅 `analysed|drafted`，host只接受同task當前candidate／evidence實際存在、未曾記過嘅milestone；呢個係受限semantic判斷，唔冒稱objective proof。`validated`仍須對應criterion嘅verified evidence。Repeat同milestone只算一次。
- Local check progress key係`criterionId＋targetFingerprint＋normalizedResultFingerprint`，排除timestamp、call ID同無關log。重跑相同結果／多次Read／改nextStep文字唔清零；新版target＋真新結果先算新證據。任何model-only progress仍受8次絕對cap限制。
- 同 task/revision/seq serialize prepare→judge result→egress→commit。New inbound、scope change、disable 同 cancel 喺 send 前再次檢查；舊 judgment 不得執行或改狀態。
- Judge timeout（沿用 **8000ms**）、malformed、無 credential 或 cap：fail-open delivery，但 task 必須 `blocked`，candidate 加固定「工作未完成／檢查暫停」提示，唔假扮 complete。唔因故障無限阻住 reply。
- 等真人／外部依賴嘅有效 reply 正常 ACK，task 維持 pending status；唔留 message delivered 觸發 SLA storm。現有 watch 可做另批依賴喚醒，唔用 daily reminder 當自動續做。
- Broker DB transaction 將成功 ACK 後嘅 task outcome 同 exact seq completion 一齊落盤；crash recovery 唔重派已知外部 side effect。Discord 已送但 DB 未記到係現有 delivery 不確定窗口，無 receipt/read-back 不盲目重送 mutation。

## 第一階段及 rollout

1. Local：真 shim＋真 broker＋fake judge，重現上面失敗情境；再跑整體 verify。
2. 準備 30 題有獨立 labels 嘅 acceptance corpus，覆蓋 continuation、legitimate stop、scope／approval、故障同 research-only。Fake judge tests 只證 routing，唔冒稱 model accuracy。
3. 實際 model evaluation 同 v2 單-thread shadow 用另一次精確 live GO；保留現有 v1 profile，唔喺本輪自動擴 fleet／開 enforce。Live scope 建議移到本工作 thread `1566416506370392084`，替換而非疊加舊 pilot，並於 GO 時指定 root request。
4. Enforce canary 必須證到 lane 真有執行下一步、產生驗收證據再收尾；只見 verdict／reply 改字唔算成功。測 pinned root、crash recovery、stop、missing GO、cap。
5. 安裝只能用 clean committed release＋durable daemon entry；驗 fresh spawn、receipt、installed hashes、profile disable rollback。唔再只 hotpatch 等下次 boot 還原。
6. v1 嘅 30-reply 觀察同 v2 acceptance 分開：唔需要等舊 pilot 湊數先寫 v2，亦唔可以將舊數據算作 v2 通過。

## 保留及未包含

唔實作自動轉 model、無限 retry、多任務規劃器、全 fleet rollout；唔將 mandatory-advisor／另一條 task gate 工作一併偷渡。既有 fixed-worker prototype 保留原樣；共用 controller 合併時只可有一個 live registry，另一個方案嘅 effect-authorizer 要獨立審核。
