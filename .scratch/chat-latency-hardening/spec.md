# 对话链路确定性延迟与长历史膨胀治理 规格

Status: done

## Problem Statement

在日常使用 `chatgpt-plugin` 进行非流式对话（尤其是开启记忆 V2、长对话历史或回复包含外部链接时），代码库存在四处确定性的延迟放大与历史膨胀缺陷：

1. **回复内任意 URL 触发无超时全量下载**：模型回复正文只要包含任意 URL，在发回消息前都会无条件执行 `isImage(link)` 裸 `fetch` + 全量 `arrayBuffer()`（无超时、不走代理、未拦截私网与重定向、甚至匹配 `ftp://` 与 `file://`），即使未开启「工具箱」导致探测结果完全无用；同时现有魔数校验把前 4 字节（8 个十六进制字符）与 4 字符数组做全等比较，存在隐性误判 Bug；一旦命中死链、慢链或大文件，会直接阻塞发消息数十秒乃至数分钟。
2. **连接断连固定干等 60 秒**：四个渠道共用的连接重试默认固定等待 `60_000ms`（最多 3 次即 180 秒），上游短时网络抖动会把单次回复硬生生拖到两分钟以上。
3. **长历史组装平方级耗时 + 记忆读取串行 Redis N+1**：OpenAI Chat 渠道的历史组装在循环内反复对整段历史重算字符 Token 估算并重建数组（$O(N^2)$，长历史与多**工具轮次**下同步阻塞事件循环）；记忆 V2 召回候选与按群读取仍逐条串行 `redis.get`（含未移出索引的已归档项），在跨容器或远程 Redis 下造成秒级前置延迟。
4. **召回记忆重复落库滚雪球**：开启记忆 V2 时，每轮召回的记忆文本被直接拼进用户消息并原样写入 Redis 对话历史，导致历史体积与上游输入 Token 随轮次快速膨胀；若仅简单改为不落库而继续拼在 Gemini 用户消息头部，又会导致相邻轮历史前缀字节变化，破坏 Gemini 隐式前缀缓存。

## Solution

在不改变正常对话功能与外部配置体验的前提下，逐项消除上述四处确定性瓶颈：

1. 未开启「工具箱」时跳过回复内 URL 的图片探测（`renderImage` 依赖 `cacheContent`，后者入口已按 `enableToolbox` 门控，跳过无副作用）；开启时仅探测 `https?://` 链接，将 `isImage(link)` 抽离至独立轻量模块 `utils/imageSniff.js`（`utils/common.js` 保留再导出，且 `apps/chat.js` 维持从 `utils/common.js` 导入以兼容既有 `mock.module` 测试），补齐严格私网/回环拦截（含 128 位 IPv6、mapped/compatible 与整数/`0x` IPv4）、禁用自动重定向、3 秒超时、直连 DNS 固定与显式代理互斥边界，并改为流式读取至多前 4 字节（兼容分片流、Node `Readable` 与 Web `ReadableStream`，在 `finally` 中释放流）按精确前缀判定魔数。
2. 将 `fetchWithConnectionRetry` 的默认连接重试退避由固定 60 秒改为指数退避 `2s → 4s → 8s`（公式 `2000 * 2 ** (retry - 1)`，最多 3 次，总等待上限 14 秒），保持内部默认常量，不新增锅巴配置项；显式传入有限非负数值 `delayMs`（含 `0`）时保持原固定间隔语义，非法值（负数/`NaN`/`Infinity`/非数字）回退指数退避，`maxRetries <= 0` 不重试。
3. 将 OpenAI Chat 历史组装改为增量累加 Token 估算并按批收集历史段后一次性组装（$O(N^2) \to O(N)$，保持工具链内部正序与首轮超预算保底语义）；将记忆库按 ID 列表读取改为去重过滤后每批最多 200 条的 `redis.mGet`（若运行环境或测试桩缺少 `mGet` 则自动回退逐条读取）。
4. 将本轮召回记忆改为独立本轮参数（`memoryBlock`）传入核心发送链路，不再写入 Redis 对话历史；其中 Gemini 渠道（普通模式、**回复通道协议**与旁路模式）统一将该记忆块下沉至**尾部动态上下文**，维持**静态基线**与历史前缀字节稳定；OpenAI Chat 与 Claude 渠道在完成关键词判定与多模态空原文兜底（Claude 对齐补齐 `'请描述这张图片'`）后，通过 `option.memoryBlock` 透传至客户端仅在出站请求副本的末条普通 `user` 消息前非破坏性前置拼接（绝不改写落库消息），Responses 渠道在本地无持久化出站 `initialInput` 上前置拼接。同步更新 `GLOSSARY.md` 与 `docs/adr/0018-gemini-prefix-cache-stability.md`。

## User Stories

1. 作为群聊/私聊用户，我希望未开启工具箱时 AI 回复里包含任何网址都不会被偷偷下载检测，开启工具箱时遇到打不开、私网跳转或超大文件的网址最多 3 秒放弃且不下载整文件，以便发消息不被死链卡死。
2. 作为对话用户，我希望上游出现瞬时断连时插件能在几秒内快速重试（2s → 4s → 8s）而不是原地干等 60 秒，以便显著缩短网络抖动时的等待体感。
3. 作为长对话用户，我希望 OpenAI 渠道在数百至上千条历史下组装请求保持线性耗时，开启记忆 V2 时读库走批量 `mGet` 而非数百次串行查询，以便消除前置 CPU 与 Redis 往返卡顿。
4. 作为开启记忆 V2 的用户，我希望每轮召回的记忆只作用于当轮对话、不反复写入历史记录滚雪球；且在使用 Gemini 渠道时召回记忆下沉至**尾部动态上下文**，不破坏已有的**静态基线**与历史前缀缓存命中率。

## Implementation Decisions

1. **回复 URL 判图边界、安全护栏与流式嗅探**
   - 仅当 `config.enableToolbox` 为真时才对回复正文中的 URL 执行 `isImage` 探测；为假时保持 `imgUrls` 仅收录来自引用项的既有 `imageLink`（不发外部请求）。
   - 正则收窄为仅匹配 `https?://`，不再匹配 `ftp://` 与 `file://`。
   - 遵循 `AGENTS.md`（不从纯逻辑测试直接导入重依赖 `utils/common.js`），将 `isImage` 抽至独立轻量模块 `utils/imageSniff.js`（默认 `fetchFn = node-fetch`，默认代理取 `Config.proxy`，支持可选 `fetchFn` / `proxy` / `dnsLookup` 依赖注入），在 `utils/common.js` 保留 `export { isImage } from './imageSniff.js'` 再导出；`apps/chat.js` 保持从 `../utils/common.js` 导入 `isImage` 以不破坏既有 `mock.module('../utils/common.js')` 单测。
   - **安全与代理互斥边界**（对齐 `AGENTS.md` 与 `docs/agent-guides/tools.md`）：
     - 所有模式均先拒绝非 `https?://` 及不安全主机名/字面量 IP——含 `localhost`、`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.168.0.0/16`、纯数字/`0x` 整数 IPv4 写法，以及 128 位解析后的 IPv6 `::`/`::1`、`fc00::/7`、`fe80::/10`、`fec0::/10`、`ff00::/8`、`64:ff9b:1::/48`、IPv4-mapped/compatible 十六进制绕过（如 `::ffff:7f00:1`、`::7f00:1`）。
     - **直连模式（未配置 `proxy`）**：在 `utils/imageSniff.js` 内独立实现并对齐 `resolveSafeRemoteMediaUrl` + `createPinnedAgent` 的私网校验与目标 IP 固定口径，先解析 DNS 并逐条校验解析结果非私网/回环/保留段，再将连接固定到已校验 IP，防 DNS rebinding；**禁止** `utils/imageSniff.js` 导入 `utils/paimonFuction.js`（避免引入循环依赖环与 `isTrustedMediaHost` 豁免）。
     - **代理模式（显式配置了 `proxy`）**：代理侧 DNS 无法由本机固定（与严格 DNS-pinning 互斥），在通过上述静态主机名/IP 校验后，通过 `utils/proxy.js` 的 `getProxy()(proxy)` 生成 `agent` 透传给 `fetchFn`（不直接调用硬编码全局配置的 `newFetch`）。
     - 两种模式均设 `redirect: 'manual'` 与 3 秒超时（`AbortSignal.timeout(3000)`），`fetch` 与流读取处于同一个 `try` 块中。
   - **流式嗅探与资源释放闭环**：非 2xx 响应或无 `response.body` 时在 `finally` 中释放流并返回 `false`；2xx 响应循环读取流分片，每次仅按需 `subarray` 截取至多 `4 - collected` 字节（防止超大首块拷贝整块），累积满 4 字节或流结束即退出循环并在 `finally` 中强制终止流（Web `ReadableStream` 调用 `reader.cancel()` + `reader.releaseLock()`；Node `Readable` 挂载空 `error` 监听并调用 `body.destroy()` 防止未捕获异常）。`< 2` 字节或空流返回 `false`；按精确字节前缀匹配魔数：JPEG 前 2 字节 `ffd8`、PNG 前 4 字节 `89504e47`、GIF 前 4 字节 `47494638`；任何异常或超时均返回 `false`。
2. **连接重试指数退避**
   - `fetchWithConnectionRetry` 默认 `maxRetries = 3`；当 `maxRetries <= 0` 时不重试且不调用 `onRetry`。
   - 当 `retryOptions.delayMs` 为有限非负数值（`typeof d === 'number' && Number.isFinite(d) && d >= 0`，含 `0`）时保持原固定间隔等待；未传或传入负数/`NaN`/`Infinity`/非数字时统一回退默认指数退避 `2000 * 2 ** (retry - 1)`（默认 3 次依次为 `2000ms`、`4000ms`、`8000ms`）。
   - 两种路径下 `onRetry({ error, retry, maxRetries, delayMs, url })` 收到的 `delayMs` 均等于本次实际等待毫秒数；等待期间 `options.signal` 中止立即 reject 且不发起下一次请求。
   - 同步维护 `utils/network-retry.js` 与 `utils/network-retry.ts`，不新增锅巴配置项。
3. **OpenAI 历史组装线性化与记忆库批量读取**
   - `ChatGPTAPI._buildMessages` 维护增量 `runningTokens`：初始计算一次可选 `systemMessage` 与 `currentRequestMessages` 的估算值；循环中仅对实际被接纳的普通父消息（含 `opts.turnContent` 替换分支，保持克隆不变量不原地修改存储对象）或工具链消息累加估算值，跳过分支（`invalid_tool_chain`、`skip_unsupported_parent`）不累加，超预算/超条数被拒的批次不计入最终返回的 `numTokens`；`includesOnlyCurrentTurn && overBudget` 时仍保底返回当前轮及对应 `numTokens`。循环内按批收集历史段（保持工具链内部 `[assistant, ...tools]` 正序），退出循环后按批逆序一次性组装 `messages` 以消除 $O(N^2)$ 数组拷贝（同步维护 `.js` 与 `.ts`）。
   - `MemoryStore` 提取内部批量读取辅助方法 `_getMemoriesByIds(ids)`：先过滤空值并去重（`[...new Set(ids.filter(Boolean))]`），空数组直接返回 `[]` 且不调用 Redis；按单批最多 200 个 ID 使用键格式 `${PREFIX}:item:${id}` 调用 `redis.mGet`，对单条 `null` 或损坏 JSON 静默跳过（与既有 `_getMemory` 一致）；当底层 `redis` 实例无 `mGet` 方法时自动回退至逐条 `get`。`listRecallCandidates` 与 `listUserGroupByGroup` 统一复用该方法，不改变现有归档索引结构。
4. **本轮召回记忆不落库与 Gemini 尾部下沉**
   - 聊天入口将召回的记忆文本保留为独立本轮字段 `memoryBlock`，写入 Redis 的 `previousConversation.messages` 仅保存用户原文（含既有 `innerOs` 行为）；下游 `chatgpt.response.post`、`cacheContent`、`renderImage` 收到的 `prompt` 同步为干净用户原文。
   - `Core.sendMessage` 入口先归一化 `memoryBlock = typeof opt.memoryBlock === 'string' ? opt.memoryBlock.trim() : ''`，保持入参 `prompt` 不被原地改写：
     - **强制工具关键词守卫**：各渠道的 `geminiForceToolKeywords` 判定仅扫描用户原文 `prompt`，不扫描 `memoryBlock`。
     - **Gemini 渠道**（普通模式、**回复通道协议**与旁路模式）：将 `memoryBlock` 纳入**尾部动态上下文**并钉死顺序——普通与旁路模式为 `groupContext → memoryBlock → contextInjection → autoReplyPrompt → quotedImageFailureHint → timeContext`；**回复通道协议**下在 `client/CustomGoogleGeminiClient.js` 将 `opt.memoryBlock` 拼入 `replyChannelTailContext`（顺序 `groupContext → memoryBlock → autoReplyPrompt → quotedImageFailureHint`，经由 `utils/geminiReplyChannel.js` 的 `makeSyncPair` 写入 `tail_context`，保留 `context_injection` 与 `time_context` 原有独立字段且不改 `makeSyncPair` 签名）。工具回调轮保留同一份 `opt.memoryBlock` 供重新投影，既不清空也不重复叠加，确保**静态基线**与工具回调轮前缀字节不变。
     - **OpenAI Chat / Responses / Claude 渠道**：
       - **空正文多模态兜底对齐**：Claude 分支在 `quoted.medias.length > 0 && !promptForClaude` 时补齐默认识图提示 `'请描述这张图片'`，与 OpenAI Chat / Responses 保持一致；
       - **OpenAI Chat（覆盖智能与非智能双分支）与 Claude**：`model/core.js` 保持传入客户端的 `messageContent` / `promptForClaude` 为干净用户原文，将归一化后的 `memoryBlock` 通过 `option.memoryBlock` 透传；分别在 `utils/openai/chatgpt-api.js`（及 `.ts`）构造 `body.messages` 与 `client/ClaudeAPIClient.js` 的 `_createMessage` 构造 `outboundMessages` 时（对齐 `timeContext` 非破坏性注入模式），仅在出站请求副本的最后一条普通 `user` 消息（Claude 跳过含 `tool_result` 的工具回调消息）文本前通过 `[memoryBlock, baseText].filter(Boolean).join('\n\n')` 前置拼接（数组内容前置到首个 `text` 块，无文本块时前置新 `{ type: 'text', text: memoryBlock }`），绝不修改 `currentMessages`、`history` 或 `_upsertMessage` / `upsertMessage` 落库对象，从而保证 Redis 历史零污染且多轮工具调用 / 主备切换 / 重试不重复拼接；
       - **Responses**：`ResponsesAPI` 不写本地 Redis，在 `model/core.js` 完成关键词判定与 `prompt || '请描述这张图片'` 兜底后，通过 `[memoryBlock, baseText].filter(Boolean).join('\n\n')` 写入当轮局部出站 `initialInput` 的用户文本即可。注：当开启 `responsesStore === true` 时，服务端 `previous_response_id` 链由 OpenAI 服务端托管持久化，不在本地 Redis 控制范围内。
   - 同步更新 `GLOSSARY.md` 中「**尾部动态上下文**」条目（纳入本轮召回记忆），并在 `docs/adr/0018-gemini-prefix-cache-stability.md` 补充记录本轮召回记忆的尾部下沉与落位顺序约束。

## Testing Decisions

好测试只断言外部可观察行为（入参、出站请求体、落库内容、返回值、超时/重试时序与调用次数），不绑定内部私有变量名；mock 只放在网络、DNS、计时器与 Redis 边界，被测逻辑执行真实生产代码。

拟覆盖的 4 处公开缝隙及既有测试先例：

1. **聊天入口与 Gemini 尾部动态上下文缝隙**（复用 `test/groupReplyChat.test.mjs` 与 `test/timeContextTailSink.test.mjs`）
   - 验证开启记忆 V2 时，召回记忆进入当轮出站请求，而写入 Redis 的对话历史仅含用户原文；
   - 验证 Gemini 普通模式、**回复通道协议**与旁路模式下，本轮召回记忆按固定顺序落入**尾部动态上下文**、不污染**静态基线**且工具回调轮不重复拼接也不清空；
   - 验证非 Gemini 渠道（OpenAI Chat、Responses、Claude）：OpenAI Chat 与 Claude 通过 `option.memoryBlock` 仅在出站请求副本末条普通 `user` 消息前拼接、其 `_upsertMessage` / `upsertMessage` 落库消息不含记忆块；Responses 仅在当轮出站 `initialInput` 拼接；三者均不吞掉纯引用图默认识图提示 `'请描述这张图片'`、不误触发 `geminiForceToolKeywords`、且多轮工具调用与主备切换/重试不重复拼接；
   - 验证 `enableToolbox: false` 时回复包含 URL 不触发 `isImage` 外部请求。
2. **网址判图与网络重试缝隙**（在 `test/` 下新增 `latencyHardening.test.mjs`，挂入 `package.json` 的 `test:latency` 并接入 `scripts.check`）
   - 验证 `isImage(link)`（从 `utils/imageSniff.js` 导入）拒绝非 `https?://`、完整私网/回环/IPv6-mapped/整数 IPv4 及 DNS 解析到私网的 URL，3 秒超时返回 `false`，非 2xx / 无 `body` / `< 2` 字节短流释放流并返回 `false`，首块 1 字节 + 次块 3 字节分片流与超大首块按需截取正确识别 JPEG/PNG/GIF 魔数并在 `finally` 终止流（同时测 Node `Readable` 与 Web `ReadableStream`），以及配置代理时通过 `getProxy()(proxy)` 透传 `agent`；
   - 验证 `fetchWithConnectionRetry` 默认按 `2000ms → 4000ms → 8000ms` 递增重试最多 3 次，显式传入 `delayMs`（含 `0`）保持固定等待，非法 `delayMs`（负数/`NaN`/`Infinity`）回退指数退避，`maxRetries <= 0` 不重试不触发 `onRetry`，以及退避等待期间 `AbortSignal` 中止立即退出。
3. **OpenAI 历史组装性能缝隙**（在 `test/` 下新增 `buildMessagesPerf.test.mjs`，同步挂入 `package.json` 的 `test:latency` 与 `scripts.check`）
   - 验证长历史（含普通对话与工具链消息、200 条与 1000 条）下 `_buildMessages` 耗时呈线性而非平方级退化，且工具链内部顺序、首轮超预算保底、跳过分支、超限丢弃与 `numTokens` 均准确。
4. **记忆库读取缝隙**（复用 `test/memoryV2.test.js`，验收时显式执行 `npm run test:memory`）
   - 验证 `listRecallCandidates` 与 `listUserGroupByGroup` 走分批 `redis.mGet`（覆盖空数组、重复 ID、200 条整批与 201 条跨批、单条 `null` 与损坏 JSON 静默跳过，且不触发逐条 `redis.get`）；
   - 验证在缺少 `mGet` 的精简 Redis mock 下自动回退逐条读取且结果一致。

## Out of Scope

- 不在本次范围新增「分段耗时总账」观测日志（后续按需单独推进）。
- 不调整 `trimConversation` 的字符/Token 换算系数，也不迁移 `6d97b52` 的超限自动清会话逻辑。
- 不改动 `enableSuggestedResponses`、`Config.debug` 默认值或 `ClaudeAPIClient` 落库图片剥离。
- 不修改记忆 V2 的归档索引清理策略或新增锅巴面板配置项。

## Further Notes

- 严格遵守 `AGENTS.md` 与 `GLOSSARY.md` 术语表，不使用各条目 `_Avoid_` 列出的禁用词，不引入含本机用户名的绝对路径（受 `test/pathLeak.check.mjs` 门禁校验）。
- 语法预检（`node --check`）仅针对修改的 `.js`/`.mjs` 文件执行（与 `test/checkSyntax.mjs` 一致，不对 `.ts` 文件执行 `node --check`）。
- 全部改动完成后以 `npm run check` 外加 `npm run test:memory`（因 `test:memory` 位于 `CHECK_EXCLUDED` 豁免列表）共同验证；未经用户明确要求不主动 `git commit` / `push`。
