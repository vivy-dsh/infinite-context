# dsh-work-context

DIVA 的进阶上下文压缩组件。它保留用户原话和最近一轮，把较早的内容转换为带来源的检查点，允许按关键词和编号回查。默认的工作视图压缩在本地完成，无需模型或 API 密钥。已有 DSH 会话直接用原生压缩日志作为原文来源，无需数据库。

## 实验入口 · 让 Agent 主动整理

在单一主会话预设中加载原生 DSH Basic 后，按需加载下列插件。保留原生工具结果裁剪和上下文溢出恢复。与自定义工作视图和主体换窗分开运行。

```js
import agentCompact from 'dsh-work-context/agent-compact'
await ctx.plugin(agentCompact, {
  mode: 'neutral', thresholdRatio: 0.8, headroomTokens: 65536,
})
```

把阈值参数设成当前 Basic 策略的值，包括小窗口所需的预留调整。已用量到达预估自动压缩线的 85% 时，插件提供一条动态提醒。大工具结果可能直接跨过提前提醒区间，原生压缩仍能优先发生。提醒在降到阈值以下时清除。切换到 `guided` 可在提醒里点名身份、关系、经历、承诺和进度。

若希望独立整理，在上面的配置里加 `dedicated: true`，替代动态提醒。普通回合成功结束、没有待处理消息且用量处于自动压缩线的 90% 至 100%（不含）时，插件在同一会话追加一次带 `memory-consolidation` 来源的用户角色消息。Agent 可以跳过、仅保存或自行请求压缩。整理期间工具守卫仅允许宿主已注册的 `save_note`、`memory_card_remember` 和 `compact`。不自动新增存档工具。当前插件实例对同一会话的同一历史版本只提醒一次，跳过后等待原生兜底。该回合会额外消耗模型调用，提示、工具参数和答复会留在会话中，可能在界面可见。

Agent 可以先使用宿主已授权的文件或记忆工具。确认保存成功后，它可以调用工具 `compact({"instructions":"保留未完成的约定和下一步计划"})`。也可以省略重点或不调用。工具只返回排队结果。到下一安全步骤，插件保留最新用户请求及后续工具交互，交由 Basic 校验并压缩较早区间。焦点只供一次摘要参考。历史已被替换时丢弃过期请求。该入口需要宿主的摘要模型，不增加数据库，不为 Agent 新增读写文件或历史的权限。原生斜杠命令保持原状。

`dsh-work-context/autonomous` 另提供回放实验函数 `reminder`、`organize`、`controller`、`focus`。由宿主提供隔离的写入函数。要求模型在出题前做一次结构化决策会改变它保存信息的频率，结果应与自然工具调用分列。

| 入口 | 输入和用途 | 运行要求 |
| --- | --- | --- |
| `dsh-work-context` | 已完成的纯文本问答，按 UTF-8 字节控制上下文大小 | Node.js，无第三方依赖 |
| `dsh-work-context/native` | 只读原生 DSH v4 会话日志，按帧建立增量索引 | Node.js 内置 Zstandard |
| `dsh-work-context/disk` | 分批写入公开文本历史、按页读取 | Node.js 内置 SQLite |
| `dsh-work-context/dsh` | 按模型窗口和 token 预算卸载工具结果、换窗、从会话日志回读 | DeepSeek Harness 的本地私有主会话 |
| `dsh-work-context/subject-window` | 校验共享时间线，记录各会话已覆盖的范围 | 由宿主提供可信的分身时间线 |

## 一分钟试用

在源码目录运行以下命令。测试基线为 Node.js 24.22.3 和 npm 12。只跑示例时可以直接执行第一行。

```sh
node example.mjs
npm ci --ignore-scripts
npm test
npm run test:audit
```

[示例](example.mjs) 用三轮合成对话演示用户撤回授权后怎样回查旧记录。可见 JSON 从 21,277 字节缩到 764 字节，旧答复的 21,031 字节可逐页恢复。样例含大量重复文字，实际效果取决于问答长度。原文仍需保存。

## 在另一个项目中使用

在本仓运行 `npm pack`。把生成的 `dsh-work-context-0.1.0.tgz` 复制到应用目录，执行 `npm install ./dsh-work-context-0.1.0.tgz`。以下示例保存为 `app.mjs` 后用 Node 运行。

```js
import { compactTurns } from 'dsh-work-context'

const turns = [
  { user: '先核对，可以提交。', assistant: '样本记录。'.repeat(2000) + '批次 KT-31 读数 17。' },
  { user: '撤回提交许可。', assistant: '已改为只读。' },
  { user: '本批次号是什么？', assistant: '我会回看原文。' },
]
const result = compactTurns(turns, {
  subjectId: 'subject_11111111-1111-4111-8111-111111111111',
  sessionId: 'demo',
  maxBytes: 1200,
})

if (!result.ok) throw Error(result.reason)
console.log(result.context)
if (result.changed) {
  const [hit] = result.lookup({ query: 'KT-31' }).matches
  console.log(hit.ref.id, hit.verified)
}
```

应用负责认证、会话隔离和原件保管。示例身份只用于测试。为每个已授权主体分配稳定的 `subject_<小写 UUID>` 和独立的 `sessionId`。不要直接采信外部调用者提供的身份。

### 返回值和回读

- 每轮只接收 `user`、`assistant` 两个字符串。工具事件、图片和隐藏字段不能混入纯文本输入。传入空列表或不合法的参数会抛错。
- `maxBytes` 只计算 `JSON.stringify(result.context)` 的 UTF-8 字节，包含 JSON 转义和外层字段。模型的系统提示、工具和输出另计。
- 放得下时 `changed` 为 `false`，全部问答位于 `context.recent`。超预算时保留最近一整轮，默认将旧段所有用户原话按顺序写入 `context.checkpoint.user`，每项是事件序号、文本块序号和原文。过往答复标为待核实，历史文本不能授权执行动作。
- 必须保留的内容放不下时返回 `{ ok: false, reason: 'protected-overflow' }`。此时保留原始输入，扩大预算或停止请求。
- 仅压缩后提供 `result.lookup`。传 `{ query }` 搜索已折叠的答复，每页最多 8 条。传 `{ id: hit.ref.id }` 获取原文，每页最多 4,096 字节。将返回的 `next` 作为相同请求的 `offset`，直到 `next === null`。搜索按条计数，取原文按 UTF-8 字节计数。
- 只把 `context` 作为历史资料交给模型。回读函数在内存中保留旧段。程序重启后，使用相同身份、原始问答和预算重建。仅留检查点无法还原原文。

## 接入 DeepSeek Harness

在独立的私有主会话上下文中，由宿主配置环境变量 `DSH_SUBJECT_ID`，然后注册插件。已用 npm 上的 DSH `0.3.0-rc.2` 与 Cordis `4.2.0` 验证。压缩器本身无需 MEMTLE、Superagent 或 DIVA。

```js
import workContext from 'dsh-work-context/dsh'

// 宿主已提供 llm、sessions、sessionPersistence、tokenMeter、tools 和 systemPrompt
await ctx.plugin(workContext)
// 用新建的主会话运行至少两轮。也可等待预算压力自动触发。
const checkpoint = await ctx.compaction.compactNow(agent, signal)
```

1. 使用能刷新并读回原始事件的持久化服务。让本插件独占 `compaction`，关闭相同范围内的基础压缩器和工具结果裁剪器。共享时间线模式也应单独运行。
2. 为模型放行 `work_evidence` 和实际使用的只读工具。软压力时先用引用替换大段只读结果，硬压力时若仍不足则尝试折叠已闭合的前缀。最近一轮保留。手动调用无安全收益时返回 `null`。
3. 通过 `work_evidence({ kind: 'result', query: 'KT-31' })` 查工具结果，或用 `kind: 'reply'` 查自己的旧答复。分页规则同上。结果仅在对应工具仍获准使用时可读。不能用通用回读接口绕过需要在线鉴权的资料来源。
4. 发生任何替换后，当前会话只允许指定的读取工具。未知写操作结果会阻止交接。提交状态不确定时应停止该会话并核对日志。保留原始日志和兼容版本以供恢复。旧会话、子代理、外部转发和多租户共享会话不在适用范围内。

工作视图 v3 在预算内按序保留双方原话。assistant 的每项是事件序号、块号和原文。优先展示包含中英文第一人称的短发言，单块上限 1024 个 UTF-16 码元。长文和未入选发言仍可按权限查证。verified=false 表示自述不能证明外部执行成功。既有 v1/v2 检查点沿用旧规则复验。

work_evidence 按关键词查找时默认检索双方对话和有权读取的工具结果。显式传 kind=conversation 同样适用于 SDK 和原生日志，短命中带 role 和原文。原生日志只额外索引首批、近期及近期第一人称短发言的位置，旧索引首次打开会重建。原生检查点 assistant 行为轮次、事件序号及原文。紧预算、长对话或隐含主语都可能导致遗漏，不能保证承诺永远进入当前窗口。

低层事件接口包括 `buildWorkView(events, boundary, scope)`、`renderWorkView(view, { limit, measure })`、`lookup(session, subjectId, args, allowed)` 与 `contextBudget(info, config, measured)`。只传入已认证、连续且未篡改的宿主事件。调用者负责校验原件访问权限。普通文本应用可直接使用 `compactTurns`。

### 可选共享时间线

`installSubjectWindow(ctx, avatars)` 从 `dsh-work-context/subject-window` 导出。宿主提供 `snapshot`、`sequence`、`hasRevision`、`projection`、`current` 和主控回复别名查询。插件安装 `avatars.window`，供宿主查询覆盖边界和检查预算。宿主负责维护可信原件、投影和当前版本。源码内的 `test/subject-window.test.mjs` 给出了最小契约示例。

## DSH 原生日志按需回读

`dsh-work-context/native` 用 Node.js 内置 Zstandard 直接读取 DSH v4 分帧压缩的 JSONL 文件。只读原文件，旁边的 .idx 保存帧范围、校验值、事件及文本块位置、类型与保留标志。移走索引可用原日志重建。不导入 SQLite，无需复制原文。只对已验证归属、本机私有、非派生的追加式会话使用此接口。

```js
import { openNativeHistory } from 'dsh-work-context/native'

const history = openNativeHistory(logPath, {
  subjectId, sessionId,
  allowed: name => permittedTools.has(name),
})
try {
  history.refresh()  // 宿主刷盘后调用
  const { matches } = history.lookup({ turn: 3, kind: 'reply' })
  if (matches.length) {
    const page = history.lookup({ id: matches[0].ref.id })
    // 继续传入同一 id 和 offset: page.next，直到 next 为 null
  }
} finally {
  history.close()
}
```

- 日志路径和主体来自可信宿主。宿主负责身份认证、隔离和保护整个目录。只允许可信进程写日志和索引。校验用于检测损坏，不提供签名或访问控制。日志轮换、截断或替换后关闭并重开。一个索引使用一个写入者。
- 打开时验证头部和已缓存前缀的末帧。refresh 只解码新增完整帧，未完成轮次不展示。save 或 close 在轮次闭合后原子保存完整索引快照。损坏索引可重建，损坏正文由宿主修复。读取同步执行，大型扫描建议交给工作线程。
- 按 turn 定位轮次，按 id 取最多 4,096 个 UTF-8 字节。文本 query 是线性扫描。默认列出可见用户原话、未核实的模型答复与获准工具结果，每页至多 8 条。kind 可选 user、reply、result、all、conversation。仅支持 read、grep、glob 的相关成功结果，逐页检查 allowed。隐藏推理、替换消息及敏感来源之后的答复不会返回。
- checkpoint({limit, measure, keep}) 按剩余历史预算生成用户指令检查点。默认用字节数，保护所有原话。若宿主能验证哪些任务已完成，可在打开时提供同步 archiveInstruction(text, turn, seq, block) 和非空 policyId。仅显式返回 true 的块可归档，保留首块及最近 keep 个块（默认 8，必要时缩至 1）。改变分类规则必须更换 policyId。遇到未刷新数据、残帧或未闭合轮次会返回 pending-history，受保护内容超限返回 protected-overflow。调用方仍需保留当前工作消息、其他权限约束和模型输出空间。
- 支持带校验和、按事件批次分帧的 session.v4.jsonl.zstd，单帧压缩和解压均限 64 MiB。此接口独立于 DSH 活动会话内的工作视图，引用编号不互换。启用读取器不会自动缩减 DSH 宿主自身的会话内存。

## 可选 SQLite 文本存储

对大量已闭合的公开文本问答，用 `dsh-work-context/disk` 增量追加。应用保留最近对话，按剩余预算获取历史检查点。每个主体、每个会话使用单独的私有 SQLite 文件，原件以明文保存。宿主负责认证、文件权限和备份。该入口不会迁移 DSH 日志，也不适用于带私有工具或多租户授权的会话。

```js
import { openHistory } from 'dsh-work-context/disk'
const history = openHistory(file, { subjectId, sessionId })
try {
  // batch 为同步可迭代的 { user, assistant } 文本对。仅追加新记录。
  history.append(batch, {
    label: turn => 'batch-' + turn,
    archiveInstruction: (text, turn) => completed.has(turn) && text === templates.get(turn),
  })
  const result = history.checkpoint({ limit: 64000 })
  if (!result.ok) throw Error(result.reason)
  const hit = history.lookup({ label: 'batch-1' }).matches[0]
  const page = history.lookup({ id: hit.ref.id })
  // page.next 非 null 时按字节继续读取。
} finally {
  history.close()
}
```

- 每次 append 在一个事务中写入正文、哈希、标签索引和保留标记，返回累计轮数，轮号从 1 开始。建议分批传入。相同内容再次追加会生成新记录。重启后按原范围打开，已有引用继续有效。
- checkpoint 默认以 UTF-8 字节计数。可传同步函数 `measure(text)` 改用分词计数。默认保留第一条、所有未获准归档的指令和最近 8 条指令，预算紧张时最近部分缩至 1 条。没有会话返回 empty，受保护内容超限返回 protected-overflow。
- 只有宿主的同步 archiveInstruction 明确返回 true 才允许归档。请基于可信完成状态和已知模板分类，保护授权变更、撤回和未解决的约束。历史资料不能授权行动。用 `lookup({kind: 'user', query})` 回查指令，默认搜旧答复。标签精确匹配和 ID 有索引，任意子串扫描正文。数据库操作同步，长扫描宜放在工作线程。使用 Node 内置 node:sqlite，部分版本会提示实验性 API。
- 内存版 compactTurns 和 renderWorkView 也接受 `archiveInstruction(text, eventSeq, block)`，仅在普通渲染超限后尝试分层。这里是从零开始的事件号和文本块号。保留首尾块，仍超限就停止。读取已归档用户原话时搜索和按 ID 翻页都指定 `kind: 'user'`。DSH 通过程序化 apply 第二参数传入同名函数，必须保持确定性以便重放。未配置时仍保留全部指令。
- 对可信、不可变的事件前缀，`createLookup(session, subjectId, allowed)` 返回可反复使用的查询函数。边界、所有者或原文变化时重建。每次读取重新校验权限。普通 lookup 每次重新验证可变输入。DSH 的 work_evidence 在同一闭合前缀内自动复用索引。

## 复验

- `npm test` 用合成数据验证预算、撤回、权限、事件回放、分页和共享时间线契约。
- `npm run test:audit` 核对实际打包清单，在临时目录离线安装并从应用端导入五个入口。
- `npm run test:dsh` 依据独立的 `integration/package-lock.json` 安装测试宿主，首次需要访问 npm。用实际打包文件运行 AgentLoop、TokenMeter 和 JSONL 持久化，覆盖两次手动换窗、连续 32 轮、错误重试和跨进程回读。模型由脚本驱动，免密运行，未评估真实模型选择工具的能力。

许可和来源见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。

## 独立整理的压力保护

启用 `dedicated: true` 后，模型仍可选择跳过、写笔记、写记忆卡或指定摘要重点。跨过整理区间时，自动压力保护仍会工作。收到下一条真实用户消息时，如果上一条助手回复单独就超过字符保护线且用量已过压缩线，插件先把该回复纳入已结束历史，交给 DSH Basic 处理。未结束的工具调用不拆分。

模型请求里的长助手或工具文本会折叠完全相同的连续片段。估算仍过大时只展示带省略标记的首尾。主请求通过同会话派生调用发送，DSH 记录的原始请求与实际发送的文本可能不同。没有自动裁剪用户指令、工具参数、图片或系统消息，因此仍可能遇到超窗。摘要流失败或无完整正文时，插件记录警告并以标明来源的本地首尾摘录降级。连续两次失败后，接下来三次摘要先用本地摘录，再尝试服务。取消信号向上传播。摘录不是存档凭证，可能丢失中间信息。原文仍由 DSH 原生日志保存，未新增数据库。

工作视图 v3 支持将连续编号的用户原话按确定性规则合并。对象的第 i 条对应序号 seq + i × step，原文为 before、first + i 的十进制表示和 after 依次拼接，i 从 0 到 count − 1。首尾和例外逐条保留。可用 `work_evidence` 的 user 类型按原序号对应的引用查原文。直接使用 `compactTurns` 时，传 `packed: true` 启用，默认仍返回逐条数组。传 `previewLatest: true` 允许在最新完整问答单独放不下时把它纳入可检索范围，并将助手首尾作为 latestUnverified 显示，recent 为空。用户文本仍受保护。没有可用预算时返回 protected-overflow。
