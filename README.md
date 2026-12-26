# dsh-work-context

DIVA 的进阶上下文压缩组件。它保留用户原话和最近一轮，把较早的内容转换为带来源的检查点，允许按关键词和编号回查。压缩过程在本地完成，无需模型、API 密钥或数据库。

| 入口 | 输入和用途 | 运行要求 |
| --- | --- | --- |
| `dsh-work-context` | 已完成的纯文本问答，按 UTF-8 字节控制上下文大小 | Node.js，无第三方依赖 |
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
- 放得下时 `changed` 为 `false`，全部问答位于 `context.recent`。超预算时保留最近一整轮，旧段所有用户原话按顺序写入 `context.checkpoint.user`，每项是事件序号、文本块序号和原文。过往答复标为待核实，历史文本不能授权执行动作。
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

## 复验

- `npm test` 用合成数据验证预算、撤回、权限、事件回放、分页和共享时间线契约。
- `npm run test:audit` 核对实际打包清单，在临时目录离线安装并从应用端导入三个入口。
- `npm run test:dsh` 依据独立的 `integration/package-lock.json` 安装测试宿主，首次需要访问 npm。用实际打包文件运行 AgentLoop、TokenMeter 和 JSONL 持久化，覆盖两次手动换窗、连续 32 轮、错误重试和跨进程回读。模型由脚本驱动，免密运行，未评估真实模型选择工具的能力。

许可和来源见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
