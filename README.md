# dsh-work-context

DIVA 的进阶上下文压缩组件。它保留用户原话和最近一轮，把较早的内容转换为带来源的检查点，允许按关键词和编号回查。压缩过程在本地完成，无需模型或 API 密钥。默认使用内存，大规模历史可选本地 SQLite。

| 入口 | 输入和用途 | 运行要求 |
| --- | --- | --- |
| `dsh-work-context` | 已完成的纯文本问答，按 UTF-8 字节控制上下文大小 | Node.js，无第三方依赖 |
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
3. 通过 `work_evidence({ kind: 'result', query: 'KT-31' })` 查工具结果，或用 `kind: 'reply'` 查未核实的旧答复。分页规则同上。结果仅在对应工具仍获准使用时可读。不能用通用回读接口绕过需要在线鉴权的资料来源。
4. 发生任何替换后，当前会话只允许指定的读取工具。未知写操作结果会阻止交接。提交状态不确定时应停止该会话并核对日志。保留原始日志和兼容版本以供恢复。旧会话、子代理、外部转发和多租户共享会话不在适用范围内。

低层事件接口包括 `buildWorkView(events, boundary, scope)`、`renderWorkView(view, { limit, measure })`、`lookup(session, subjectId, args, allowed)` 与 `contextBudget(info, config, measured)`。只传入已认证、连续且未篡改的宿主事件。调用者负责校验原件访问权限。普通文本应用可直接使用 `compactTurns`。

### 可选共享时间线

`installSubjectWindow(ctx, avatars)` 从 `dsh-work-context/subject-window` 导出。宿主提供 `snapshot`、`sequence`、`hasRevision`、`projection`、`current` 和主控回复别名查询。插件安装 `avatars.window`，供宿主查询覆盖边界和检查预算。宿主负责维护可信原件、投影和当前版本。源码内的 `test/subject-window.test.mjs` 给出了最小契约示例。

## 超长历史与按需读取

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
- `npm run test:audit` 核对实际打包清单，在临时目录离线安装并从应用端导入四个入口。
- `npm run test:dsh` 依据独立的 `integration/package-lock.json` 安装测试宿主，首次需要访问 npm。用实际打包文件运行 AgentLoop、TokenMeter 和 JSONL 持久化，覆盖两次手动换窗、连续 32 轮、错误重试和跨进程回读。模型由脚本驱动，免密运行，未评估真实模型选择工具的能力。

许可和来源见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
