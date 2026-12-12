# chatgpt-plugin 长历史延迟与非流式回复卡顿调研

调研日期：2026-12-12  
当前仓库分支：`v2`（本地 `HEAD` = `origin/v2` = `upstream/v2` = `169542f`，2026-12-03）

## 1. 核心结论

1. **「群友修过的长历史卡几十秒屎山」确实存在，且主修复已合入当前 `v2`，但二阶段线性化与记忆不落库优化未合入。**
   - 原问题由贡献者 **宾宾喵 (`Binbin-miao`)** 定位并修复（`Binbin-miao/chatgpt-plugin` `bc6173f` → `upstream/v2-bak-20261125` `7bb8b3b`）：原 `utils/openai/chatgpt-api.js` 的 `_buildMessages` 在循环里对全量历史反复执行 `js-tiktoken` 逐字 BPE 编码，实测 300 条历史耗时 **58s → 1.5s**。
   - 该主修复已由 `misaka20002` 于 2026-11-25 通过 **`e23844a`** 移植进当前 `v2`（主对话链路已不再调用 `js-tiktoken`）。
   - 但 `upstream/v2-bak-20261125` 上的 **`25635ed`**（`_buildMessages` 从 `O(N²)` 改 `O(N)` 增量累加 + 记忆块仅贴本轮不落库重放）与 **`6d97b52`**（`context_length_exceeded` 回退耗尽后重置会话）**均未合入当前 `v2`**；`bc6173f` 中把连接重试间隔从 60s 降为 2s 的改动也未移植。
2. **「非流式 47s 结束，体感约两分钟才看到回复」在当前 `v2` 里有多个真实可触发的阻塞点**，最典型的是：**60s 固定连接重试 / 回退重跑**、**工具多轮串行调用**、**`generateSuggestedResponse` 同步二次调 `SubLLM`**、**`isImage(link)` 无超时无代理拉取回复内 URL**。

---

## 2. Git 与上游提交核对

| Commit | 分支/仓库 | 日期 | 作者 | 说明 | 当前 `v2` 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `e23844a` | `v2` (`origin`/`upstream`) | 2026-11-25 | misaka20002 | `feat: 恢复 token 预算字符估算并移除压缩重试链`（移植自 `7bb8b3b`） | **已合入** |
| `7626ff8` | `v2` (`origin`/`upstream`) | 2026-12-03 | eggacheb | Gemini 前缀缓存优化、尾部动态上下文下沉、25% 分批裁剪 | **已合入** |
| `c27269c` | `v2` (`origin`/`upstream`) | 2026-12-03 | eggacheb | 上提 `providerInputControls`，统一 4 种接口上下文预算 | **已合入** |
| `25635ed` | `upstream/v2-bak-20261125` | 2026-11-25 | misaka20002 | `feat: 群记录零滞后并线性化请求组装`（`_buildMessages` 1000 条 566ms→7ms + 记忆不落库） | **未合入** |
| `6d97b52` | `upstream/v2-bak-20261125` | 2026-11-20 | 宾宾喵 | `fix: 上下文超限改为回退耗尽后重置会话` | **未合入** |
| `bc6173f` | `Binbin-miao/chatgpt-plugin` | 2026-11-11 | 宾宾喵 | 原始性能修复（含连接重试退避 60s→2s、死代码清理） | 仅主体通过 `e23844a` 移植 |

截至 2026-12-12，`AIGC-Yunzai/chatgpt-plugin` 与 `eggacheb/chatgpt-plugin` 均无未合并 PR。

---

## 3. 「非流 47s 结束但体感 2 分钟才回复」的真实阻塞链路

### 3.1 API 请求/返回后到 `e.reply()` 之前的高嫌疑阻塞点

1. **连接断连 60 秒固定退避 + 回退重跑**
   - 位置：`utils/network-retry.js:67-88`、`utils/providerFallback.js:59-76`
   - 机制：4 个客户端共用 `fetchWithConnectionRetry`，默认 `delayMs = 60_000`（干等 60 秒再重试，最多 3 次）。长历史非流请求在 47s 附近遇上游断连/空回时，总耗时直接变成 `47s + 60s + 47s ≈ 2.5 分钟`。若 `result.text` 为空，`runProviderFallback` 还会按 `[main, main, backup]` 自动再跑一遍，耗时翻倍。
2. **工具调用多轮串行循环**
   - 位置：`model/core.js:644-675, 824-964`、`client/ClaudeAPIClient.js:291-420`、`client/CustomGoogleGeminiClient.js:563-761`
   - 机制：智能模式下同一轮内多个工具按 `for...of` 串行执行，随后带全量历史再次发起非流请求（上限 `llm_maxToolRounds`，默认 3 轮）。若日志只看到第一轮 47s，2–3 轮叠加即达 90–140s。
3. **`generateSuggestedResponse` 同步阻塞二次调 `SubLLM`**
   - 位置：`apps/chat.js:1656-1666` → `utils/chat.js:53-58` → `model/SubLLM.js:96-250`
   - 触发条件：`config.enableSuggestedResponses === true`（默认 `false`），纯文本回复分支。
   - 机制：在 `e.reply()` 前串行 `await` 一次同模型（含思考参数）的非流调用；OpenAI `api` 渠道还会把完整 `chatMessage.conversation`（system + 全量历史）`JSON.stringify` 后塞进去，无法命中前缀缓存，单次可再拖 30–70s。
4. **`isImage(link)` 对回复中任意 URL 无超时无代理全量拉取**
   - 位置：`apps/chat.js:1250-1256` → `utils/common.js:634-644`
   - 触发条件：回复正文含任何 `http(s)://` 链接即无条件执行（即便未开工具箱图片模式）。
   - 机制：裸 `fetch(link)` 无 `AbortSignal` 超时、不走 `Config.proxy`，并执行 `await response.arrayBuffer()`。一旦模型吐出慢链、死链、大文件或被墙链接，会直接把 `e.reply()` 卡死数十秒至数分钟。
5. **输出渲染/语音后处理**
   - 图片模式 Puppeteer 截图（`apps/chat.js:1622-1629, 1758-1820`，常见 3–15s，正文超 `autoUsePictureThreshold` 也会自动触发）；
   - TTS 语音合成（`apps/chat.js:1615`）；
   - 分句模拟真人延时（`apps/chat.js:1579-1585, 1667-1674`，`isConvertSentenceToArrayReply: true` 时每句后 `sleep` 2–7s）。

---

## 4. 当前 `v2` 仍残留的长历史性能隐患

1. **`ChatGPTAPI._buildMessages` 仍为 $O(N^2)$ 重复正则估算**（`utils/openai/chatgpt-api.js:59-63, 642-720`）
   - 每次向前取 1 条父消息，就对整个 `nextMessages` 重算 `estimateMessageTokens`（内含 `text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g)`）并重建数组。
   - 本机 Node 实测（每条 ~360 汉字 + 5k system）：`N=50` 耗时 `10.0 ms`，`N=200` 耗时 `111.8 ms`，`N=500` 耗时 `705.4 ms`；若 `chatgptBlockCount=0` 且历史累积到 `1500~2000` 条，单次纯 CPU 同步阻塞可达 `6~12s`（工具多轮还会倍增）。该问题在未合入的 `25635ed` 中已线性化为 `O(N)`。
2. **记忆块落库滚雪球 + `trimConversation` 字符预算过宽**（`apps/chat.js:1039, 1111`、`utils/providerFallback.js:117-140`）
   - 开启 `enableMemory` 时，每轮召回的 `memoryPrompt` 直接拼进 `prompt` 并原样存进 `previousConversation.messages`，多轮后历史中重复堆叠大量相同记忆文本（`25635ed` 已修但未合入 `v2`）。
   - `trimConversation` 以 `chars > budget * 2` 判定裁剪，而中文约 `1.14~1.2 token/字`，实际放行约 `2.3~2.4 × budget` 的中文 Token，加速上下文膨胀与上游推理变慢。
3. **`MemoryStore.listRecallCandidates` 串行 Redis N+1**（`utils/memory/store.js:800-819`）
   - 开启 `enableMemory` 时每条消息遍历 `user`/`user_group`/`group` 三个集合的全部 ID（含未从索引移除的已归档记忆），逐条 `await this._getMemory(id)`，未使用 `redis.mGet`。远程或跨容器 Redis 下可耗 1.5–10s；若另配了子模型召回还会叠加一次最多 30s 的 `SubLLM` 请求。
4. **`Config.debug` 默认 `true` 的全量同步日志打印**（`utils/config.js:93`、`client/CustomGoogleGeminiClient.js:394-396, 436-438`、`client/ClaudeAPIClient.js:160-163, 185-187`、`apps/chat.js:1105-1107`）
   - Gemini / Claude 每轮（含工具轮）对完整 `body` / `response`（含 base64 图片）做 `JSON.stringify(..., null, 2)` 同步刷日志。
5. **群聊记录在 OpenAI API / Responses 智能模式下重复拉取两次**（`model/core.js:569, 585, 725, 790`），且分页超过 200 条时每页强制休眠 `500~1000ms`（`model/Onebot11_MessageHistoryManager.js:218`）。
6. **`ClaudeAPIClient` 落库未剥离 base64 图片**（`client/ClaudeAPIClient.js:275, 305, 326, 339`），在未注入内存 `opt.history` 的 `SubLLM._chatClaude` 多轮场景下会连带原图反复读写 Redis。

### 已排除项
- `js-tiktoken` 已不在主对话热路径；
- 主对话各客户端通过 `createAttemptHistory` 注入内存 `Map`，链表读取不走 Redis N+1；
- 记忆每日提炼走定时任务，不阻塞回复；`ChatCooldown` 只做并发拒绝，不排队阻塞。
