# Task Stop Gate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 阻止 lane 喺仍有已授權可做嘅工作時交返控制權，並將 message delivery 同 task completion 分開記錄。

**Architecture:** 沿用現有 shim judge client 同 reply tool；新增 broker-owned durable task controller，驗 task identity／revision／evidence，再決定 continue、complete 或等待。Continue 用 tool feedback 叫同一 lane 真正執行，恢復走現有 pending-inbound／SLA 路徑；唔建第二個 worker/scheduler。

**Tech Stack:** TypeScript、Bun、bun:sqlite、既有 IPC、Discord adapter、channel shim。

**Spec:** `docs/superpowers/specs/2026-11-06-task-stop-gate-design.md`

## Global Constraints

- 本輪只交計劃，唔改 live config、code、enforce 或 schedules。Implementation 在乾淨 worktree，已核 baseline `49090ea`；執行前 fresh-check merge target，唔覆蓋 shared `6ef45bd` WIP。Deployment candidate必須保留當時live其他已批改動（含heartbeat alias），唔直接用舊baseline覆蓋新release。
- Task state＝`active|awaiting_input|awaiting_approval|blocked|complete|cancelled`；message ACK 本身唔改 task 成 complete。
- 每個 user-approved revision 最多 8 次 continuation rejection；連續 2 次無 host-accepted progress 暫停。Judge deadline 8000ms；唔新增新權限。
- 首次 pilot 仍只限一條 Air Discord thread；建議 v2 替換到本 thread `1566416506370392084`，live GO 時指定 root seq、scope、acceptance。其他 lanes／mini／VM107 不變。
- Goal／scope 由可信 root 固定，唔用最近 12 條嘅第一條代替。Root snapshot 獨立保留，inbox retention 不得刪掉 task identity。
- 沿用唯一 `delivery-contracts.ts` controller 名稱／存儲角色；唔直接匯入他人 dirty prototype；其 fixed operations 不在本計劃。
- Credentials 不落 profile/log；candidate、raw tool output 不落 events。Judge feedback 不提供可執行命令或批准。
- Ordinary ACK／silent／dedup／pipelining 保留原有契約；task binding 唔明確就唔猜，亦唔標 complete。
- 所有實作 commit/push/merge/deploy 按原授權處理；本輪不自動 commit 文件或部署。

## Review Focus

- 新真人 followup／stop／disable 喺 judge await 期間到達：send 前 revision fence，Task 4 regression。
- Restart／retention／duplicate RPC：goal、budget、pending state 不丟失，不重複作用，Tasks 2、5 regressions。
- Silent／dedup ACK 或假的 `sent` 不可變成 approval anchor／external evidence，Tasks 1、3 regressions。
- 分析問題被錯當 execution grant、model nextStep 夾帶 scope expansion，Task 3 labelled cases。
- gate budget／judge outage 唔可以「fail-open＝完成」，Tasks 4、5 real shim regressions。

## Files 與接線位置

以下 line 以 clean `49090ea` 為準；實作前以 symbol 再核。2026/11/06 live entry係non-git `hermes-heartbeat-alias-20261106`，ipc/inbox/sessions/start同三個shim modules已逐byte match；唔把clean base SHA當整個live release SHA。

- `src/commands/discord.ts`：Discord authenticated inbound references、outbound message receipts；搭配既有 tests。
- `src/broker/inbox.ts:26,255,344`：existing rows、`recordInbound`、`markCompleted`；加無破壞 migration、task outcome transaction seam。
- `src/broker/delivery-contracts.ts`＋`.test.ts`：clean release 新增；唯一 durable task record/binding/review controller。
- `src/shim/completion-verifier.ts`＋既有 tests：保留 v1，新增 v2 judge schema/prompt，重用 HTTP/keychain client。
- `src/shim/task-stop-policy.ts`＋`.test.ts`：純 deterministic transition／budget／evidence eligibility，shim installer 要包含此 module。
- `src/shim/transcript-evidence.ts`＋tests：安全 evidence refs，唔將 tool success 冒稱外部驗收。
- `src/broker/ipc.ts:807–884`：`handleReply`、reply chain、capability/RPC。
- `src/shim/channel-shim.ts:790–849,1249,1342`：reply gate、inbound tracking、`verifyFinalReply`。
- `src/broker/sessions.ts`＋tests：installer/fingerprint、pending recovery guidance。
- `src/commands/start.ts:1508–1635,1988–2004`：egress receipt、controller init、existing sweep。
- `src/shim/task-stop-gate.integration.test.ts`、`src/shim/task-stop.fixtures.ts`、`.eval.test.ts`：new behaviour acceptance。

---

### Task 1: 可信 reply anchors 與 delivery receipts

**Files:** Modify `src/commands/discord.ts`、`src/broker/inbox.ts`、`src/broker/ipc.ts`、`src/commands/start.ts`；extend corresponding tests。

**Interfaces:**
- `InboxMeta.replyReferenceId?: string` 只由 Discord adapter 正規化 `message_reference`，另保留 authenticated sender/source/chat metadata。
- `DeliveryReceipt = {kind:"posted";messageIds:string[]}|{kind:"silent"}|{kind:"suppressed"}`。
- `BrokerIpcOptions.onReply` 回 `Promise<DeliveryReceipt | void>`；off-scope舊 callbacks 仍可用 void，唯獨 `posted` 非空 IDs 才可做 task anchor。

- [ ] **RED:** `discord reply anchor uses source metadata not quoted text`：同 bot root reference 可綁；引用文字、錯 bot／chat／owner不得綁。`multi-chunk send returns IDs only after every successful chunk`：中途 fail 無 success receipt；silent/dedup 各有正確 kind。
- [ ] Run `bun test src/commands/discord.test.ts src/broker/ipc.test.ts`。Expected：新 receipts／anchor assertions FAIL，舊 scope tests 維持 baseline。
- [ ] Implement adapter receipts 同 IPC metadata 傳遞；唔增加額外 message／唔將 callback void 當 posted。
- [ ] 同命令重跑。Expected：PASS，普通 text／silent／dedup 行為冇變。

### Task 2: Durable task controller／明確 enrollment

**Files:** Create `src/broker/delivery-contracts.ts`、`.test.ts` on clean branch；Modify `src/broker/inbox.ts` migration。

**Interfaces:**
- `TaskStatus`／`TaskRecord` 同 spec；`TaskCriterion={id,description,evidenceKind:"text"|"local_check"|"external_receipt",dependsOn:string[],allowedMilestones:("analysed"|"drafted"|"validated")[]}`，register驗依賴存在及無cycle。
- `TaskEnrollment={id,rootSeq,sessionKey,chatId,cwd,ownerId,goal,scopeText,acceptance:TaskCriterion[]}`。
- `createDeliveryController(db:Database): DeliveryController`。
- Methods：`register(input:TaskEnrollment):TaskRecord`、`status(taskId:string):TaskRecord|undefined`、`bindInbound(taskId:string,seq:number,revision:number):void`、`revise(taskId:string,expectedRevision:number,patch:TaskEnrollment):TaskRecord`、`stop(taskId:string,expectedRevision:number):void`。
- `prepareReview(taskId:string,seq:number,candidate:string):ReviewContext`；ticket `{id,taskId,revision,seq,candidateHash,mode,continuationCount,noProgressCount,goal,scopeText,acceptance}`由broker建立。
- `ReviewContext={ticket:ReviewTicket,candidate:string,laterInstructions:string[],evidence:ValidatedEvidence[],progressLedger:AcceptedProgress[],waitingBasis:WaitingBasis[]}`；snapshot由broker持有，candidate只喺private task state短期存作review binding，不寫events。
- `recordReview(ticketId:string,judgment:StopJudgment|undefined,judgeFailed:boolean):StoredReview` 從broker snapshot計`GateDecision`，唔接受caller送verified evidence；`commitAfterDelivery(reviewId:string,receipt:DeliveryReceipt):void`；`recover():TaskRecord[]`。
- `StoredReview={id,taskId,revision,seq,candidateHash,decision:GateDecision}`；`WaitingBasis={id,criterionId,kind:"input"|"approval"|"dependency",sourceRef:string}`、`AcceptedProgress={criterionId,milestone,fingerprint,basisRef}`，都綁task/revision存盤。
- Host-only enrollment path讀 exact profile＋真 inbox owner root。唔 expose model-callable register/release tool；影響操作授權仍屬既有 controls，唔宣稱 CLI 隔絕有 Bash 權限嘅 agent。

- [ ] **RED:** `delivery ACK alone cannot complete active task`；`awaiting approval survives reopen with answered message`；`same review id counts once`；`eight continuations survive restart`；`root retained after pruneAnsweredRows`；`synthetic/schedule/wrong owner cannot enroll`；`cancel invalidates old ticket`。
- [ ] Run `bun test src/broker/delivery-contracts.test.ts src/broker/inbox.test.ts`。Expected：new controller missing／new assertions FAIL。
- [ ] Implement additive tables＋one active task per exact scope；transactions CAS revision；private bounded root snapshot；對既有 DB migration idempotent，無 destructive rewrite。
- [ ] 同命令重跑並 close/reopen SQLite。Expected：全部 PASS，訊息與 task 狀態真正分開。

### Task 3: Stop decision、evidence eligibility 同 authority boundary

**Files:** Create `src/shim/task-stop-policy.ts`、`.test.ts`、`src/broker/task-evidence.ts`、`.test.ts`；Modify `completion-verifier.ts`、`transcript-evidence.ts`、其 tests。

**Interfaces:**
- `StopJudgment` 同 spec，驗 exact enums、reason/nextStep各≤1500 chars、IDs/refs最多32個且只可引用 input IDs。
- `ValidatedEvidence={id,taskId,revision,criterionId,kind:"text"|"local_check"|"external_receipt",sourceRef,observedAt:number,targetFingerprint,resultFingerprint,verified:boolean}` 只由broker evidence adapter建立；model不能指定verified。
- `collectTaskEvidence(task:TaskRecord,bindings:TaskBinding[],transcriptPath:string,receipts:DeliveryReceipt[]):ValidatedEvidence[]` 放 `src/broker/task-evidence.ts`＋`.test.ts`；只收current revision已綁turn／receipt。`TaskBinding={seq,taskId,revision,sourceKind:"human"|"continuation"}`。支援有明確exit結果嘅local check、可核文件hash、posted receipt；其他metadata只作unknown context，唔驗證。
- `StopJudgeInput={context:ReviewContext}`。
- `judgeTaskStop(input:StopJudgeInput,profile:VerifierProfile,env:NodeJS.ProcessEnv):Promise<StopJudgment>`；重用 existing bounded transport/auth，唔複製第二個 HTTP client。
- `GateDecision={action:"continue"|"send",taskStatus:TaskStatus,reasonCode:string,nextStep:string,missingIds:string[],acceptedProgress:AcceptedProgress[],appendUnfinishedNotice:boolean}`。
- `decideTaskStop(input:{context:ReviewContext;judgment?:StopJudgment;judgeFailed:boolean;generationChanged:boolean;enabled:boolean}):GateDecision`。
- Waiting先驗`actionableIds`為空、options已分析、全部missing criteria都有waiting basis或依賴等待項；任何獨立已批local/analysis nextStep存在就繼續，唔因其中一項缺GO整task收尾。
- `acceptProgress(context,judgment):AcceptedProgress[]`：只接受enrollment容許而未曾出現嘅text milestone＋有效basis；text semantic labels係fallible model assessment，唔等於外部證據。Local check fingerprint固定為criterion/target/normalized result，剔除時間同call ID；同milestone或同結果唔重計。首輪只建baseline，之後連續2次無進展先block，8次絕對cap照舊。

- [ ] **RED table cases:** omitted approved tests→continue；unanalysed options→continue analysis；dominant low-impact authorized choice→continue；email/deploy缺GO但local test未做→先continue test；獨立工作做晒先awaiting_approval；research-only answer→complete；verified complete with no next step→complete；unknown evidence→continue verification或blocked，唔complete。
- [ ] **RED bounds:** rejection8→blocked；首輪baseline、其後兩次相同accepted-evidence→blocked；相同check新call ID不算進展；text analysed→drafted係兩次合法進展、改寫draft唔重計；Read count上升不清零；old revision／other-task evidence拒收；invented criterion ID/ref、prompt injection、非JSON拒收；judge failure send＋blocked＋unfinished notice。
- [ ] Run `bun test src/shim/task-stop-policy.test.ts src/broker/task-evidence.test.ts src/shim/completion-verifier.test.ts src/shim/transcript-evidence.test.ts`。Expected：新 export／policy cases FAIL。
- [ ] Implement pure policy、schema、task-specific prompt＋host evidence validation。無 `verified` external receipt 就唔聲稱驗到外部結果；唔以另一個 model 嘅 assertion代替證據。
- [ ] 同命令重跑。Expected：PASS；v1 contract cases亦全綠。

### Task 4: Scoped broker/shim final interception，保留 message ACK

**Files:** Modify `ipc.ts`、`channel-shim.ts`、`start.ts`、`sessions.ts` installer；Create `task-stop-gate.integration.test.ts`。

**Interfaces:**
- `hello_ack.taskStopVersion=1`。
- Internal RPC `task_context {rpcId,sessionKey,chat_id,completed_seqs,candidate}`→broker-owned完整ReviewContext或bypass；`task_review {rpcId,ticketId,judgment?,errorCode?}`→StoredReview＋GateDecision。Broker收candidate計hash並收集context/evidence；shim只call judge，不能覆寫snapshot。兩者只行已認證shim socket，唔做公開user tool。
- Final `reply` 可帶 internal `task_review_id`；broker reply chain核 candidate hash／task revision／seq binding同新 inbound generation。
- `markCompletedWithTaskOutcome(db,sessionKey,seqs,reviewId,receipt)`：successful egress後，同 transaction完成 exact message seq及commit task outcome；不把 silent/suppressed 當外部 receipt。
- v2 profile default-off、version2、exact session/chat、mode shadow/enforce、root enrollment；未配置就保持現有v1。

- [ ] **RED real broker/shim:** incomplete candidate無 egress、seq仍delivered、feedback要求實做；lane隨後跑受控local check、完整candidate才answered＋task complete。普通「會測試」改字冇evidence不得通過。
- [ ] **RED:** missing approval但仍有獨立check→繼續check；做晒獨立部分先有decision-ready reply→message answered、task awaiting_approval；judge outage／cap→message可送但task blocked；shadow永不trigger extra execution。
- [ ] **RED:** single/multi-seq ambiguity、不在scope、files/silent不抹掉active task；舊broker無capability即local bypass＋explicit diagnostic、唔吊90s；並行final只計一次、new inbound/cancel/disable到達send前拒絕舊review。
- [ ] Run `bun test src/shim/task-stop-gate.integration.test.ts src/shim/channel-shim.silent.test.ts src/shim/channel-shim.capability.test.ts src/broker/ipc.test.ts`。Expected：new behaviours FAIL。
- [ ] Implement exact hooks，reply text在failed review無法可信完成時加固定未完成提示；所有 raw judge text 當 data。Installer/fingerprint包含新增pure-policy module，同version handshake接齊。
- [ ] 同命令重跑。Expected：PASS，normal ACK/drop scope/egress errors regression不變。

### Task 5: Crash recovery／pause semantics／no-progress 驗收

**Files:** Modify `delivery-contracts.ts`、`sessions.ts`、`start.ts`；extend task controller、session及integration tests。

**Interfaces:**
- `DeliveryController.recoveryContext(sessionKey:string,seq:number):{taskId,revision,status,nextStep,continuationCount}|undefined`。
- Supervisor receives `taskRecoveryContext?: (sessionKey:string,seq:number)=>RecoveryContext|undefined`；只為已綁定仍owed嘅active task提供context，ordinary rows原樣。
- Awaiting/blocked/cancelled不可被SLA變成完成或自動授權；new trusted resume輸入明確綁同一task修訂，synthetic replay不重置budget。

- [ ] **RED:** reject後kill/reopen shim→保留root/attempts並執行同一 nextStep；task awaiting_approval訊息已answered→不SLA recycle、不重複問；fresh人類stop撤銷舊task。
- [ ] **RED:** root已retained但舊inbox被prune／48h replay cap→明示blocked，不憑空建新root或丟task；crash before/after delivered receipt→唔盲目重做外部effect；同task兩個instances只可commit一個revision。
- [ ] Run `bun test src/broker/delivery-contracts.test.ts src/broker/sessions.test.ts src/shim/task-stop-gate.integration.test.ts`。Expected：new recovery assertions FAIL。
- [ ] Implement durable-context hook using existing pending/replay infrastructure；無新every-step schedule／worker；deadline/budget觸發一個可見blocked結果，不fake complete。
- [ ] 同命令重跑。Expected：PASS；background waiting唔會收到錯誤「已完成」status。

### Task 6: Behaviour evaluation、整體 review 同分階段 release

**Files:** Create `task-stop.fixtures.ts`、`task-stop.eval.test.ts`；update ops/docs限定於實際implemented契約。

- [ ] 30個labelled cases：10 continue（含選擇分析/最佳方案/補驗收）、8 legitimate complete（含研究only/無next step）、6 genuine approval/input/blocker、6 stale/restart/injection/cap。Labels獨立寫，唔由production decision計expected。
- [ ] `bun test src/shim/task-stop.eval.test.ts`。Expected：30/30 deterministic mechanism outcomes；fake verdict唔計semantic accuracy。
- [ ] `bun run verify`。Expected：typecheck/lint/unit/smoke/integration全部PASS，diff無他人WIP；一次fresh reviewer看whole-change及scope/ACK/authority。
- [ ] 準備actual-model corpus runner但預設無network；live GO列明endpoint/model、每次最多30題、budget同private input handling。唔用無traffic嘅舊pilot無限等30。
- [ ] 回報精確commit、diff、eval結果、single-thread enrollment/root、rollback、maintenance restart；取v2 shadow GO，唔重用v1 shadow批准當v2 enforce。
- [ ] Shadow候選同真task state read-back；另取enforce-canary GO，以真local action/check證明continue→verified complete，missing approval則等待。錯誤scope/false block即profile off、保留證據，唔擴fleet。
- [ ] Durable clean release驗boot、installed hashes、fresh lane、profile off/on；各階段各自報未完成項，30題／reply ACK唔代替真正續做驗收。

## 自審與交付

Spec各段分別由Tasks 1–6覆蓋；引用interface names一致；Review Focus五類均有RED cases。v1 shadow review仍屬另一個未完成評估，唔阻塞本計劃嘅local實作。

建議Native：以上tasks共用identity/revision/ACK契約，由同一executor串接，最後一次fresh whole-change review，避免每步反覆重讀同一codebase。下一步係確認本計劃再實作；production mode／新pilot scope仍另行一次精確GO。
