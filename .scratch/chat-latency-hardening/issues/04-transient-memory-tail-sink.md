# 04: 召回记忆不落库并下沉至 Gemini 尾部动态上下文

**What to build:** 将记忆 V2 每轮召回的记忆文本改为独立本轮参数 `memoryBlock` 传入核心发送链路，不再写入 Redis 对话历史避免滚雪球膨胀；其中 Gemini 渠道（普通模式、回复通道协议与旁路模式）将其统一纳入**尾部动态上下文**以保住**静态基线**与历史前缀缓存，OpenAI / Responses / Claude 渠道在完成关键词判定与多模态空原文兜底后仅拼在当轮局部出站用户消息前且不落库，并同步更新领域文档。

**Blocked by:**
- 01: 未开工具箱跳过判图并加固 `isImage` 流式魔数嗅探（共用 `apps/chat.js` 与 `test/groupReplyChat.test.mjs`，避免并行修改冲突）
- 03: OpenAI 历史组装线性化与记忆库批量 `mGet` 读取（共用 `utils/openai/chatgpt-api.js` 与 `utils/openai/chatgpt-api.ts`，避免并行修改冲突）

**Status:** done

## Acceptance Criteria

- [x] `apps/chat.js` 在 `config.enableMemory` 召回记忆后，将其保留为独立本轮字段 `memoryBlock` 传给 `Core.sendMessage`，不再拼入写入 `previousConversation.messages` 的用户原文（用户原文中既有 `innerOs` 注入与落库行为保持不变；下游 `chatgpt.response.post`、`cacheContent`、`renderImage` 收到的 `prompt` 同步为干净用户原文）。
- [x] `model/core.js` 入口先归一化 `memoryBlock = typeof opt.memoryBlock === 'string' ? opt.memoryBlock.trim() : ''`，保持入参 `prompt` 不被原地改写：
  - 各渠道的 `geminiForceToolKeywords` 判定仅扫描用户原文 `prompt`，绝不扫描 `memoryBlock`；
  - Gemini 渠道（普通模式、**回复通道协议**与旁路模式）将 `memoryBlock` 透传给客户端进入**尾部动态上下文**，不写入 `systemInstruction` 或**静态基线**，不污染历史轮次内容；
  - **OpenAI Chat 与 Claude 渠道**：Claude 分支在 `quoted.medias.length > 0 && !promptForClaude` 时对齐补齐 `'请描述这张图片'` 兜底；`model/core.js` 保持传给客户端的 `messageContent`（覆盖 `if (opt.enableSmart)` 与 `else` 双分支）和 `promptForClaude` 为干净用户原文，并将归一化后的 `memoryBlock` 通过 `option.memoryBlock` 透传给客户端。`utils/openai/chatgpt-api.js`（同步 `.ts`）在构造出站 `body.messages` 时、`client/ClaudeAPIClient.js` 在 `_createMessage` 构造出站 `outboundMessages` 时，参照 `timeContext` 非破坏性注入模式，仅在出站请求副本的末条普通 `user` 消息（Claude 跳过含 `tool_result` 的工具回调轮）文本前通过 `[memoryBlock, baseText].filter(Boolean).join('\n\n')` 前置拼接（数组内容前置至首个 `text` 块，无文本块时前置 `{ type: 'text', text: memoryBlock }`），绝不修改 `currentMessages`、`history` 或 `_upsertMessage` / `upsertMessage` 落库消息，确保 Redis 历史零污染且多轮工具调用 / 主备切换 / 重试不重复拼接；
  - **Responses 渠道**：`ResponsesAPI` 不写本地 Redis，在 `model/core.js` 完成关键词判定与 `prompt || '请描述这张图片'` 兜底后，通过 `[memoryBlock, baseText].filter(Boolean).join('\n\n')` 写入当轮局部出站 `initialInput` 的用户文本（注明 `responsesStore === true` 时由 OpenAI 服务端托管持久化）。
- [x] `client/CustomGoogleGeminiClient.js` 将 `opt.memoryBlock` 纳入**尾部动态上下文**固定顺序：
  - 普通 Gemini 与旁路模式：`groupContext → memoryBlock → contextInjection → autoReplyPrompt → quotedImageFailureHint → timeContext`；
  - **回复通道协议**：在 `client/CustomGoogleGeminiClient.js` 将 `opt.memoryBlock` 拼入 `replyChannelTailContext`（顺序 `groupContext → memoryBlock → autoReplyPrompt → quotedImageFailureHint`），经由 `utils/geminiReplyChannel.js` 的 `makeSyncPair` 写入 `tail_context`（保留 `context_injection` 与 `time_context` 原有独立字段，不改 `makeSyncPair` 签名）；
  - 工具回调轮保留同一份 `opt.memoryBlock` 供重新投影，既不清空也不重复叠加，确保**静态基线**与工具回调轮前缀字节不变。
- [x] 同步更新 `GLOSSARY.md` 中「**尾部动态上下文**」条目（补入本轮召回记忆），并在 `docs/adr/0018-gemini-prefix-cache-stability.md` 补充说明本轮召回记忆同样遵循尾部下沉约束与上述落位顺序（全文不引入禁用词）。
- [x] 在 `test/groupReplyChat.test.mjs` 与 `test/timeContextTailSink.test.mjs` 补充端到端/集成测试：
  - 验证开启记忆 V2 时召回记忆进入当轮出站请求、落库 Redis 历史不含记忆块；
  - 验证 Gemini 普通模式、**回复通道协议**与旁路模式下记忆按上述精确顺序落入**尾部动态上下文**、工具回调轮**静态基线**字节不变且不清空也不重复拼接；
  - 验证非 Gemini 渠道（OpenAI Chat、Responses、Claude）：OpenAI Chat 与 Claude 经 `option.memoryBlock` 仅在出站请求副本末条普通 `user` 消息前拼接、其 `_upsertMessage` / `upsertMessage` 落库消息不含记忆块；Responses 仅在当轮出站 `initialInput` 拼接；三者均满足纯引用图无正文时不吞掉 `'请描述这张图片'` 默认识图提示、记忆命中关键词不误触发 `geminiForceToolKeywords`、且多轮工具调用与主备切换/重试不重复拼接。
- [x] 修改的 `.js`/`.mjs` 文件通过 `node --check`，且 `npm run check` 全绿。

## Comments

- **实现与测试验证**：修改 `apps/chat.js`、`model/core.js`、`client/CustomGoogleGeminiClient.js`、`utils/openai/chatgpt-api.js`/`.ts`、`client/ClaudeAPIClient.js`、`GLOSSARY.md`、`docs/adr/0018-gemini-prefix-cache-stability.md`、`test/groupReplyChat.test.mjs` 与 `test/timeContextTailSink.test.mjs`。`npm.cmd run test:group-reply`（101/101 pass）、`npm.cmd run test:providers`（121/121 pass）与 `npm.cmd run check` 全绿。
- **双轴审查结论**：Standards 与 Spec 双轴首轮均「无发现」，零 Blocker / 零 Major / 零 Minor 直接收敛。
