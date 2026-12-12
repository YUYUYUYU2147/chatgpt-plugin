# 对话链路确定性延迟与长历史膨胀治理 — 规划对话导出

导出日期：2026-12-12  
对应规格：`.scratch/chat-latency-hardening/spec.md`  
对应调研：`.scratch/research-long-history-latency.md`

## 1. 背景与调研实测事实

1. **群友长历史修复核对**：
   - 本地 `v2` = `origin/v2` = `upstream/v2` = `169542f`（2026-12-03）。
   - 宾宾喵（`Binbin-miao`）修复的 `js-tiktoken` 逐字 BPE 编码瓶颈（300 条历史 58s → 1.5s）已通过 `e23844a`（2026-11-25）合入 `v2`。
   - `upstream/v2-bak-20261125` 上的 `25635ed`（`_buildMessages` 线性化 `O(N²) → O(N)` + 记忆块不落库）与 `6d97b52`（超限重置会话）未合入 `v2`；`bc6173f` 中连接重试退避 60s → 2s 未移植。
2. **本机实测数据**：
   - 当前 `v2` 的 `ChatGPTAPI._buildMessages`（`utils/openai/chatgpt-api.js:642-720`）在本机 Node 实测（每条 ~360 汉字 + 5k system）：`N=50` 为 `10.0ms`，`N=200` 为 `111.8ms`，`N=500` 为 `705.4ms`；`chatgptBlockCount=0` 且历史达 `1500~2000` 条时可达 `6~12s` 同步阻塞。
3. **非流式 47s 结束但体感两分钟的实锤瓶颈**：
   - `apps/chat.js:1250-1256` 收集的 `imgUrls` 仅传给 `cacheContent` / `renderImage`，而 `cacheContent` 入口第一行即 `if (!Config.enableToolbox) return`，但未开工具箱时仍无条件对回复所有 URL 跑 `isImage(link)`（裸 `fetch` + 全量 `arrayBuffer()`，无超时无代理，正则含 `ftp`/`file`，且 `buf.toString('hex', 0, 4)` 与 4 字符数组比对存在存量魔数 Bug）。
   - `utils/network-retry.js:68-72` 默认 `maxRetries = 3, delayMs = 60_000`（四个渠道全部走默认值）。
   - `utils/memory/store.js:800-834` 的 `listRecallCandidates` 与 `listUserGroupByGroup` 逐条串行 `await this._getMemory(id)`，而同文件 `fetchRawRows` 已用 200 条一批的 `redis.mGet`。
   - `apps/chat.js:1039, 1111` 将召回的 `memoryPrompt` 直接拼进 `prompt` 并写入 `previousConversation.messages`。

## 2. 用户拍板决策（全部按推荐确认）

- **Q1（`isImage` 边界与流式嗅探）**：`!config.enableToolbox` 时跳过 `responseUrls` 的 `isImage` 检测；开启工具箱时正则收窄为 `https?://`，将 `isImage` 抽至独立轻量模块 `utils/imageSniff.js`（`utils/common.js` 再导出），加私网/回环拦截、`redirect: 'manual'`、3 秒超时、支持 `Config.proxy`、流式读取至多前 4 字节按精确前缀判定魔数后立即终止流（兼容 Node `Readable` 与 Web `ReadableStream`）。
- **Q2（召回记忆不落库与 Gemini 缓存）**：选 **方案 B**——召回记忆改为独立本轮参数 `memoryBlock`，不落库 Redis；Gemini（普通模式、**回复通道协议**与旁路模式）下沉至**尾部动态上下文**以保住**静态基线**与历史前缀缓存；其他渠道拼在当轮出站用户消息前且不落库、不参与强制工具关键词扫描。同步更新 `GLOSSARY.md` 与 `docs/adr/0018-gemini-prefix-cache-stability.md`（不另开新 ADR）。
- **Q3（连接重试退避）**：默认改为指数退避 `2s → 4s → 8s`（最多 3 次，总等待 14 秒），保留内部默认常量不新增锅巴配置项，兼容显式传 `delayMs`（含 `0`）。
- **Q4（记忆库批量 `mGet`）**：同时替换 `listRecallCandidates` 与 `listUserGroupByGroup`，按 200 一批 `redis.mGet`，空数组直接返回 `[]`，单条 `null`/损坏 JSON 静默跳过，缺 `mGet` 时自动回退逐条 `get`，不动归档索引清理。
- **测试缝隙确认**：复用 `test/groupReplyChat.test.mjs`、`test/timeContextTailSink.test.mjs`、`test/memoryV2.test.js`，在 `test/` 下新增 `latencyHardening.test.mjs` 与 `buildMessagesPerf.test.mjs` 挂入 `npm run check`（`test:latency` 槽位），并显式跑 `npm run test:memory`。
- **拆票确认**：拆为 4 张垂直切片票（01、02、03、04），其中 02 依赖 01（共用 `test:latency` 槽位与测试文件），推荐按 01 → 02 → 03 → 04 顺序落地。

## 3. 明确排除（Out of Scope）

- 本次不加分段耗时总账日志；
- 不改 `trimConversation` 字符预算系数、不迁移 `6d97b52`；
- 不改 `enableSuggestedResponses`、`Config.debug` 默认值或 `ClaudeAPIClient` 落库图片剥离；
- 不新增锅巴配置项。
