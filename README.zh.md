# hermes-broker

> 多会话 Claude broker：长驻、**订阅计费**的 Claude Code 会话 —— 每个 Discord/Telegram 频道一条「lane」，跑在 tmux 里，由一个 AF_UNIX broker 统一调度。

> **从 [sypsyp97/claude-hermes](https://github.com/sypsyp97/claude-hermes) 分叉**（它本身又 fork 自 [moazbuilds/claudeclaw](https://github.com/moazbuilds/claudeclaw)）。MIT。基础 Hermes daemon、Telegram/Discord 桥接、SQLite 状态引擎和 memory 层都继承自上游；本分叉新增 broker + 每条 lane 的 channel-shim，把 Discord 消息路径从按消息计费的 `claude -p` 切换过去。

> 🇬🇧 [English README](README.md)

## 这是什么

hermes-broker 为每个频道维持一个**长驻的交互式 `claude` 会话**，而不是每条消息起一个按量计费的 `claude -p` 子进程。每个频道对应一条「lane」：自己 tmux 会话里的长驻 `claude --channels` REPL，计费走你的 Max/Pro **订阅**而非按 token 的 API 计量。

一个受监督的 **broker**（即原 Hermes daemon）持有唯一的 Discord gateway、路由、白名单，以及一个**持久化 SQLite inbox**。它通过 AF_UNIX socket 把消息分发给 N 个轻量的**每-lane MCP channel-shim**，每个 shim 只粘住一条 `claude` REPL。一条 lane 崩了不会让其它 lane 变聋；每条入站消息都会被持久化、ack、去重、可重放。任何一条 lane 都可以 `tmux attach` 进去实时观察。

计量版 `claude -p` 路径仍在，由 `discord.useBrokerSessions` 开关控制（一键回滚）。

部署后的系统到底怎么跑 —— launchd、日志、inbox 恢复、出站安全模型、single-flight 与 wedge 自愈 —— 见 [docs/broker-operations.md](docs/broker-operations.md)。最初的设计论证归档在 [docs/archive/2026-06-10-broker-design-phase0.md](docs/archive/2026-06-10-broker-design-phase0.md)（历史文档：它描述的是系统建成之前的样子）。

## 与 claude-hermes 的差别

| | hermes-broker | claude-hermes（上游） |
| --- | --- | --- |
| 消息路径 | 每频道一条长驻交互式 `claude --channels` 会话 | 每条消息一个 `claude -p --resume` 子进程 |
| 计费 | 订阅（Max/Pro）—— 长驻交互式会话 | 按消息计量 / API 计费 |
| 会话寿命 | tmux 里的长驻「lane」，可 attach、可单独重启 | 每回合起停 |
| 传输 | AF_UNIX broker + 每-lane stdio MCP channel-shim | 直接 `Bun.spawn` CLI |
| 投递可靠性 | 持久化 SQLite inbox（`pending`→`delivered`→`answered`）、去重、有序重放 | 进程内，重启后无重放 |
| 故障隔离 | 按 lane 隔离；broker 是唯一必须常驻的组件 | 按子进程，无共享 gateway |
| 出站 | 单一 broker 持有的路径，由 `assertBrokerEgressAllowed` 把关（白名单 + lane 归属） | runner 直接 `sendMessage` |
| 定时任务 | broker 持有的行，能扛过 lane recycle 和 daemon 重启 | 会话内计时器，重启即丢 |
| 工具权限 | lane 跑在 permission-bypass 模式（见 [权限控制](#权限控制)） | 四档可配置的 `security.level` |

其余部分 —— Telegram/Discord 桥接、heartbeat、cron、自动晋升的 skills pipeline、memory 层、verify 把关的自我进化 loop —— 均继承自 claude-hermes，按下文所述工作。没有 Web dashboard，对外只有 Telegram 和 Discord 两个入口。

## 安装

本分叉（broker）**从源码跑** —— broker 和每-lane shim 不在上游 plugin 里。clone 之后把 Claude Code 指向这个工作树：

```bash
git clone https://github.com/tkwong/hermes-broker.git
cd hermes-broker
bun install
bun run verify
```

```
/plugin marketplace add /absolute/path/to/hermes-broker
/plugin install claude-hermes@claude-hermes
/claude-hermes:start
```

setup wizard 会一路引导你配 model、heartbeat、Telegram、Discord 和 security；配完 daemon 就在后台跑起来了。唯一的 runtime 依赖是 Bun —— 如果没装，`start` 会问你要不要自动装一个。

在 `.claude/hermes/settings.json` 里设 `discord.useBrokerSessions: true` 才会把 Discord 走 broker。**默认是 `false`**（计量版 `claude -p` 路径），这样升级不会悄悄改掉你的计费方式 —— 但 broker 才是本分叉存在的意义，它面向的每一套部署都是开着跑的。除非某节另有说明，本 README 描述的都是 `useBrokerSessions: true` 的行为。

如果这个 workspace 之前跑过上游的 Claw daemon，第一次 `start` 会把 `.claude/claudeclaw/` 一次性迁移到 `.claude/hermes/`，老目录原样留着当保险。

### 原味 claude-hermes（不带 broker）

只要上游 agent、不要 broker 的话，改从 Claude Code plugin marketplace 装：

```
/plugin marketplace add sypsyp97/claude-hermes
/plugin install claude-hermes@claude-hermes
/claude-hermes:start
```

## 功能

### 自动化
- **Heartbeat：** 周期性 check-in，间隔、静默时段、prompt 都可配。heartbeat prompt 可以是内联字符串或文件路径；改了不用重启 daemon。
- **Cron jobs：** 带时区的定时任务，支持重复和一次性。job 文件每 30 秒热重载，不用重启。
- **持久化 schedules（broker 持有）：** lane 可以用 `schedule_task` shim 工具给自己登记重复任务。`/loop` 或任何会话内计时器都绑死在那个 `claude` 进程上，下一次 recycle 或 daemon 重启就无声死掉；这些则是 broker inbox DB 里的行。触发时它走正常的 `sendInbound` 注入一条合成入站消息，因此白拿持久化行、UNIQUE 去重、lane 懒冷启动和有序重放。两种 spec：`every:<seconds>`（下限 `MIN_EVERY_SECONDS` = 60，所以打错成 `every:5` 也变不成注入水管）和 `daily:HH:MM`（宿主本地时间）。每次触发的 message id 按时槽确定（`sched:<id>:<next_fire_at>`），两次 sweep 抢同一个时槽会塌成一行；daemon 停机期间错过的 schedule 补触发**恰好一次**，不会连爆。用 `list_schedules` / `cancel_schedule` 管理。见 `src/broker/schedules.ts`。
- **脚手架（`/claude-hermes:new`）：** `new job <name>`、`new skill <name>`、`new prompt <name>` 会写出带合理 frontmatter 的模板文件，省得手搓 YAML。也能当 CLI 跑：`bun run src/index.ts new job my-job --schedule "0 9 * * *"`。
- **自我进化（`bun run scripts/evolve.ts`）：** 可选的本地工具，接一段任务描述（CLI 参数 / stdin / Discord/Telegram 消息），让本地 Claude 实现它，跑完整 verify pipeline，绿了 commit、红了 `git restore`。小步、verify 把关、全程写日志。由人触发，不是 cron —— verify 那关就是安全网。

### 通信
- **Telegram：** 文字、图片、语音（whisper.cpp 或任何 OpenAI 兼容 STT 端点）。daemon 控制类斜杠命令（`/reset`、`/compact`、`/status`、`/peek`、`/watch`）在进模型之前就被拦下，不会当聊天内容转发进去。
- **Discord：** DM、服务器 mention/回复、语音消息、图片附件，以及斜杠命令 —— `/start`、`/reset`、`/recycle`、`/model`、`/effort`、`/compact`、`/status`、`/context`、`/peek`、`/watch`，加上任何以命令形式暴露的 skill。
- **出站 reaction：** bot 可以**发**表情回应（懂限流 —— reaction PUT 遇 429 会遵守 `Retry-After` 而不是静默丢弃）。但它目前**不读**你加的 reaction：`GUILD_MESSAGE_REACTIONS` intent 有申请，却没有 `MESSAGE_REACTION_ADD` handler，所以 reaction 只是一条出站通道。
- **实时活动流（opt-in）：** 列在 `discord.streamChannels` 里的频道会看到 lane 干活时的 `⏳ <tool>` 实时状态行，长回合不再只有一个干巴巴的「正在输入」。直接从 settings 实时读，加频道不用重启。thread 继承父频道的设置。
- **收尾后仍在干活的指示：** lane 回了 `final` 之后还在自主干活时，会发一条原地编辑的 ⏳ 状态，活干完就清掉。`discord.workingIndicator`，默认开。
- **带时间感的消息：** 前缀帮 agent 推理延迟和每日节奏。
- **实时状态出口：** 任务进度会回流给触发的人 —— Discord reaction、Telegram 正在输入、或终端行 —— 所以长跑的 `evolve` 或 heartbeat 回合不会一片死寂。

### Discord 频道策略
daemon 按频道名自动路由：
- **`listen-*` / `ask-*`** —— 自由回应模式，不用 @ 也会回。
- **`deliver-*`** —— 只投递、不互动（用于广播）。
- **服务器频道** —— 默认：per-channel-user 记忆，只在被 mention/回复时回应。
- **DM** —— 默认：per-user 记忆，每条都回。
- **手动覆盖：** SQLite 里的 per-channel `channel_policies` 行优先于按名字得出的默认值。

### 多会话 lane（Discord + Telegram）
开了 `useBrokerSessions` 之后，每个频道/thread 通过 broker 拿到自己的长驻 **tmux lane**（一个长驻 `claude --channels` 会话）：
- **互相独立：** 一个频道/thread 对应一条 lane；一条崩了不会让其它变聋。
- **并行处理：** 不同 lane 之间不互相阻塞。
- **自动创建 + 冷启动：** 新频道/thread 的第一条消息会拉起它的 lane；被 idle 回收或 recycle 掉的 lane 在下一条消息时冷启动（持久化 inbox 会重放没答过的 prompt）。重放有 48 小时上限，免得一堆被遗弃的积压把冷启动的 lane 永久堵死。
- **thread 当子任务：** lane 可以用 `create_thread` 开一个 Discord thread，该 thread 变成自己的一条 lane。带上 `task` 参数，新 lane 会立刻开工。
- **自愈：** shim 掉了 broker socket 的 lane 会被识别出来（tmux 还活着但 pong 已经陈旧）并自动 recycle。
- **Idle 回收：** `discord.idleReapMinutes`（默认 60，`0` 关闭）会杀掉闲置 lane 的会话；下条消息再冷启动。
- **可 attach：** `tmux attach -t hermes-workspace-<hash>-<rand>` 实时围观。

**Lane 工具**（每-lane MCP shim，`src/shim/channel-shim.ts`）：`reply`、`progress`、`create_thread`、`recall_memory`、`fetch_history`、`list_lanes`、`workflow_watch`、`schedule_task`、`list_schedules`、`cancel_schedule`。`reply` 是**唯一**的出站路径 —— 普通 assistant 文本永远到不了频道。

关掉 broker 时，计量路径保持每消息一会话的模型。它取代的那套上游 per-thread 路由模型归档在 [docs/archive/MULTI_SESSION.md](docs/archive/MULTI_SESSION.md)。

### 搜索与回忆
- **消息镜像：** broker 流量会实时镜像进 lane 自己的 `messages` 表，带 `(origin, origin_id)` 出处，所以实时写入的消息和之后 backfill 重放的同一条会塌成一行而不是变双份。设计上就是尽力而为 —— 镜像失败只记日志并吞掉，绝不冒泡进发送路径。
- **`recall_memory`：** 跨会话搜索持久化 memory 加 lane 自己 project/频道里的历史对话。
- **`fetch_history`：** 从 broker 自己的 message log 回读近期对话 —— 不调平台 API，Discord 和 Telegram 行为一致。按调用方 lane 隔离（fail-closed）并有分页上限。
- **FTS5 + `trigram` tokenizer：** 默认的 `unicode61` 不切 CJK，所以中文搜索一直返回空。migration `006_messages_trigram.sql` 改用 `trigram` 重建索引；查询短于 3 个字符时回落到 `LIKE`。搜索词会被引号包成 fts5 字面短语（`asPhrase`，`src/state/fts.ts`），让查询里的 `-`、`:`、`*` 留在数据里而不是变成操作符 —— 没加引号的 `broker-poc` 以前会炸成 `no such column: poc`。

### 可靠性与控制
- **Agentic 模型路由：** 按关键词/短语把每个回合分类成 `planning`（→ Opus）或 `implementation`（→ Sonnet）。模式在 `settings.json` 里完全可配；关掉就锁死单一模型。
- **按 lane 的 model/effort 覆盖：** `settings.model` 和 `settings.effort` 是全局的 —— 所有 lane 同一档。`/model` 和 `/effort` 会把 per-cwd 覆盖写进 `.claude/hermes/lane-overrides.json`（刻意不写 `settings.json`，那是 daemon 的地盘），按 lane 的 cwd 索引，spawn 时读回。没有 `channelDirectories` 映射的频道共用 daemon-cwd 那条 lane，所以覆盖它会连带动到所有其它未映射频道 —— 这是既有的隔离模型，不是新坑。
- **Lane 模型 fallback：** `settings.fallback.chain` 是一串**真实 model id**，主模型过载或被封时按顺序试。直接写你真正想要的 id —— 包括经 `laneApi` 提供的非 Anthropic 模型 —— spawn 时会翻译成 Claude Code 认识的 `fallbackModel` / `modelOverrides` 组合。没有它的话，一次组织级 Anthropic 封锁会让所有机器上的所有 lane 同时躺平。spawn 时读取的配置：recycle 一次才生效。
- **`laneApi`：** 可选地把 broker lane 走一个 Anthropic 兼容代理。`baseUrl` 和 `keychainService` 两者都必填；token 在 spawn 时从 macOS keychain 读取，**绝不**落进 settings。不配就是走直连订阅 OAuth。
- **Gateway single-flight（按 token）：** broker 的 socket 探测是按 *cwd* 的，所以看不见另一个目录里跑着同一个 bot token 的第二个 daemon —— 于是出现重复回复和陈旧注册表导致的静音。`src/broker/gateway-lock.ts` 改用 hash 过的 **token** 在与 cwd 无关的位置加锁，两个 daemon 因此指向同一个锁文件；死进程留下的陈旧锁会被回收。
- **Gateway 聋耳扫描：** 单向聋掉的 socket 照样心跳、照样 ACK、照样能 POST，所以所有本地信号都说健康。每 `discord.gatewaySweepMinutes`（默认 10）daemon 会向 REST API 问一次：被监视的频道里有没有 gateway 从没派发过的白名单消息；命中就补回来*并*强制重新 IDENTIFY。
- **重启风暴刹车：** 两个 watchdog 的恢复手段都是 `process.exit(1)` 让 launchd 重新拉起干净的 daemon —— 对*瞬时* wedge 是对的，对重启后依然存在的根因就是灾难（launchd 没有「N 次后放弃」）。`src/broker/restart-guard.ts` 把退出时间戳持久化到磁盘（内存计数器永远读到零），滚动窗口内超过上限就拒绝退出：宁可留一个已知降级、并且明确告知运维的 daemon，也不要一个无限的、能杀穿整个机群的 loop。
- **降级 daemon 告警升级：** 刹车把 daemon 卡在坏状态时，告警绝不能走那个已经坏掉的子系统。`src/broker/degraded-alert.ts` **永远先写哨兵文件**（不走网络，所以不会被它要报告的故障连坐），然后**先试 Telegram 再试 Discord**（不同主机、`Connection: close`、不共用连接池 socket），并记录每条通道的结果。什么都不吞 —— 一次被 `.catch(() => {})` 静默掉的告警，正是把一次故障拖成七小时的原因。
- **孤儿 lane 对账：** boot 时 broker 会重新 bind socket，于是上一个 broker 留下的 shim 陷入重连循环，而它们的 tmux 会话还占着真正的 `claude` 进程 —— 在你的会话上限里被重复计数。对账过程会杀掉上一个 broker 留下、无法认领的 tmux 会话，之后的 sweep 再清理始终没重新 hello 的孤儿。
- **Trust seed：** 冷启动的 lane 如果 cwd 是 Claude Code 没见过的，会停在交互式「Is this a project you trust?」菜单上。lane 没有 TTY，没人按键：shim 永远不 hello，watchdog 就一路重生回同一个对话框。`--dangerously-skip-permissions` **管不了**这个 —— trust 按项目存在 `~/.claude.json`，不在权限模式里。把一个 cwd 写进 `channelDirectories` / `groupDirectories` 本身*就是*运维的信任决定，所以只有这些 cwd 会被预置。
- **Connect watchdog：** `discord.connectTimeoutSeconds`（默认 120，最小 30）是新 spawn 的 lane 必须在多久内说 hello，否则算启动失败。它得宽到足够覆盖「一边 compact 一边恢复几 MB transcript」—— 卡太紧会杀掉正常启动中的 lane。
- **Idle context relief：** 长命 lane 如果 context 快满、且已闲置 `contextRelief.idleMs`（默认 3 小时），会收到一条 distill 入站（把要紧的东西刷进 memory），随后**重置**会话 —— 换新 id，因为 recycle 的 `--resume` 只会把臃肿的 context 再加载回来。由 `minGapMs`（默认 24 小时）限频。
- **Autocompact thrash 检测：** 当 Claude Code 自己的「Autocompact is thrashing」横幅出现时，**不**触发 relief（正在 thrash 的 lane 忙着 compact，答不了 distill）。改为告警运维（`thrashAlert`），并且连续 thrash 满 `thrashResetMs`（默认 10 分钟，`0` = 只告警）的 lane 会被自动重置到全新会话 —— 这是唯一能打破这个 loop 的手段。欠着的回复会在新 context 上重放，所以 lane 会自己答出来，不用人手救。
- **Skill 自动晋升：** 7 天窗口内跑够 ≥20 次且成功率 ≥85% 的候选 skill 会被晋升为 `active`。晋升后的 rollback 窗口内成功率跌破 70% 就退回 `shadow`。阈值在 `src/learning/config.ts`，可调。
- **Evolve 安全护栏：** 自改 subagent 的 system prompt 永远前置一串硬规则 —— 不准 `git stash`、不准切分支、不准 `--no-verify`、不准 force push、不准写 cwd 以外。护栏放在 `prompts/EVOLVE_GUARDS.md`，并有一份保守的内联 fallback，所以它不可能静默失效。
- **抗崩溃的 daemon 注册表：** `~/.claude/hermes/daemons.json` 用原子 tmp-write + rename，写到一半被 SIGKILL 也不会把注册表抹掉。
- **父 daemon 保护：** 在某个 daemon 自己的 Claude 子进程里跑 `/stop`、`/stop-all`、`/clear`，绝不会杀掉正在跑它们的那个 daemon。

### 权限控制

**在把 lane 开放给你自己以外的人之前，先读这节。**

- **`security.level` —— 四档工具权限，全都是无人值守（不弹权限询问）：**
  - `locked` → 只有 `Read`、`Grep`、`Glob`；限定在项目目录内。
  - `strict` → 除 `Bash`、`WebSearch`、`WebFetch` 外全部；限定在项目目录内。
  - `moderate` → 全部工具；限定在项目目录内。
  - `unrestricted` → 全部工具，不限目录。

  ⚠️ **这四档只对计量版 `claude -p` 路径生效。** `buildSecurityArgs`（`src/runner.ts`）只在计量 runner 里被调用，别处都没有。**broker lane 是无条件带 `--dangerously-skip-permissions` spawn 的**（`src/broker/sessions.ts`），根本不看 `settings.security`。如果你跑的是 `useBrokerSessions: true` —— 也就是本分叉存在的那种部署 —— 设 `level: "locked"` 什么都限制不了。请把一条 lane 当作宿主上的完整 shell 权限来看待。
- **白名单：** `discord.allowedUserIds` / `telegram.allowedUserIds` 才是「谁能跟 daemon 说话」的真正闸门。Discord snowflake 超过 `Number.MAX_SAFE_INTEGER`，所以 id 是从 settings 原始文本里读的，不经 `JSON.parse`（后者会静默四舍五入）。
- **按用户的 lane ACL：** `discord.userLanes` / `telegram.userLanes` 把用户 id 映射到他可以够到的 lane cwd 列表。不配 = 不设限；配了 = fail-closed 到那份列表，并且是拿*解析后*的频道 cwd 去比对。它管的是**某个人能够到哪条 lane —— 不是那条 lane 能做什么**。因为 lane 依然以 bypass 模式 spawn、`security.allowedTools` 又是全局的，把一个外人锁死在一条 lane 上，仍然等于把宿主上的完整 Bash 交给那条 lane。收紧这一点是另一件还没做完的工作（`src/user-lanes.ts`）。
- **出站：** 所有出站消息都走单一的、broker 持有的路径，由 `assertBrokerEgressAllowed` 把关（白名单 + lane 归属）。lane 发不进它不拥有的频道。

## 记忆

三层，从稳定到易变：

- **身份** —— `prompts/{SOUL,IDENTITY,USER}.md` + 项目 `CLAUDE.md` + `.claude/hermes/memory/` 里的 per-workspace 覆盖。跨回合逐字节一致，好让 CLI 的 prompt cache 保持热。
- **情景** —— `state.db` 把每个成功回合记进 `messages` 表；FTS5 做搜索，一个小的 importance 启发式 + recency/relevance 打分做排序。broker lane 另外会把实时流量镜像进同一张表（见 [搜索与回忆](#搜索与回忆)）。
- **运行时摘要** —— 每次调用 Claude 都会把 `state.db` 里确定性生成的摘要注入附加 system prompt，所以全新会话一开始就能看到近期的持久化事实，外加此前会话的紧凑片段。
- **原语** —— 四块 opt-in 或人工把关的东西，全都接进了运行时：
  - `.claude/hermes/memory/blocks/` 里带标签的 memory block 会以 `<block:NAME>…</block>` 形式进 system prompt。
  - `.claude/hermes/memory/agent/` 是一块 scratchpad，走六操作协议（`view / create / strReplace / insert / del / rename`）。
  - 每晚一次的 `Dream` pass 消化旧消息并给 `MEMORY.md` 去重。由 `settings.memory.dreamCron` 控制。
  - 学到的 skill 放在 `.claude/hermes/skills/<name>/`。候选捕获默认开着，会记录每个成功回合的真实工具轨迹，除非显式把 `settings.learning.captureCandidateSkills` 设成 `false`；只有*你*把某个标成 `active`，它才会被镜像进 `.claude/skills/hermes_<name>/`，被 spawn 的 agent 才看得见。

## Verify pipeline

`bun run verify` 跑五个阶段，任何一个失败都是致命的：

```
typecheck → lint → unit → smoke → integration
```

自我进化 loop 只有五个全绿才会 commit，否则 `git restore` 并另起一条日志。内圈迭代用 `bun run verify --fast`（typecheck + unit）。

## 开发

```bash
bun run typecheck   # tsc --noEmit
bun run lint        # biome check src tests scripts
bun run fmt         # biome format --write
bun test src        # 单元测试
bun test tests/smoke
bun test tests/integration
```

设计文档在 `docs/superpowers/specs/`，运维笔记在 `docs/notes/`，被取代的文档在 `docs/archive/`。

## License

MIT —— 见 [LICENSE](LICENSE)。

## 致谢

从 [sypsyp97/claude-hermes](https://github.com/sypsyp97/claude-hermes) 分叉而来 —— 除 broker 和每-lane channel-shim 之外的一切都直接基于它。claude-hermes 本身又起源于 [moazbuilds/claudeclaw](https://github.com/moazbuilds/claudeclaw) 的 fork；至今仍同名的那些文件（Telegram + Discord 桥接、语音转写、cron/heartbeat 脚手架）都是对着测试套件从头重写的。

自我进化的节奏（小步、verify 把关、全程写日志）取自 [yologdev/yoyo-evolve](https://github.com/yologdev/yoyo-evolve)。

memory 层借鉴了若干开源 agent-memory 项目的想法：
- **带标签的 block** 与每槽预算 —— [Letta](https://github.com/letta-ai/letta)（前身 MemGPT）。
- **六操作 agent scratchpad 协议**（`view / create / strReplace / insert / del / rename`）—— Anthropic 的 [`memory_20250818`](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) 工具形态。
- **Dream 式离线整合**（摘要、去重、失效）—— [Honcho](https://github.com/plastic-labs/honcho)。
- **`(SKILL.md + description + trajectory)` 的 skill 库 + FTS 检索** —— [Voyager](https://github.com/MineDojo/Voyager) 的 skill library 模式。
- **importance · recency · relevance 打分** —— 斯坦福 Generative Agents 论文（[Park et al., 2023](https://arxiv.org/abs/2304.03442)）。
- **情景 + 语义分层，以 FTS5 作为检索骨干** —— 呼应 [Zep](https://github.com/getzep/zep) 和 [mem0](https://github.com/mem0ai/mem0)，但不带 graph / vector store。
