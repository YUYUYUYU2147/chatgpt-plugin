# 03: OpenAI 历史组装线性化与记忆库批量 `mGet`

**What to build:** 消除长历史组装的 $O(N^2)$ CPU 同步阻塞与记忆库召回的串行 Redis N+1 往返：OpenAI Chat 渠道改为增量累加 Token 估算并消除循环内数组重复拷贝，记忆库按 ID 列表读取改为去重过滤后每批最多 200 条的 `redis.mGet`（缺 `mGet` 时自动降级）。

**Blocked by:** 01: 未开工具箱跳过判图并加固 `isImage` 流式魔数嗅探（复用 `package.json` 的 `test:latency` 槽位接入 `scripts.check`）

**Status:** done

## Acceptance Criteria

- [x] `utils/openai/chatgpt-api.js` 与 `utils/openai/chatgpt-api.ts` 同步更新：`_buildMessages` 维护增量 `runningTokens`，初始估算一次可选 `systemMessage` 与 `currentRequestMessages`；循环中仅对实际被接纳的普通父消息（含 `opts.turnContent` 替换分支，保持克隆不变量不原地修改存储对象）或工具链消息累加估算值，跳过分支（`invalid_tool_chain`、`skip_unsupported_parent`）不得累加，超预算/超条数被拒的批次不得计入最终返回的 `numTokens`；`includesOnlyCurrentTurn && overBudget` 时仍保底返回当前轮及对应 `numTokens`。
- [x] 循环内改为按批收集历史段（保持工具链内部 `[assistant, ...tools]` 正序），退出循环后按批逆序一次性组装 `messages`，彻底消除 $O(N^2)$ `concat` 拷贝；条数上限与 20% 预算余量判定语义保持不变。
- [x] 在 `test/` 下新增 `buildMessagesPerf.test.mjs` 并追加到 `package.json` 的 `test:latency`（已接入 `scripts.check`），验证含普通消息与工具链消息的长历史（200 条与 1000 条）下 `_buildMessages` 耗时呈线性而非平方级退化，并验证工具链内部正序、首轮超预算保底、跳过分支与超限丢弃边界下 `numTokens` 与裁剪结果准确。
- [x] `utils/memory/store.js` 抽出内部批量读取辅助方法 `_getMemoriesByIds(ids)`：先过滤空值并去重（`[...new Set(ids.filter(Boolean))]`），空数组直接返回 `[]` 且不调用 Redis；按单批最多 200 个 ID 使用键格式 `${PREFIX}:item:${id}` 调用 `redis.mGet`，对单条 `null` 或损坏 JSON 静默跳过（与既有 `_getMemory` 保持一致）；当 `redis` 实例不具备 `mGet` 方法时自动降级回逐条 `get`。
- [x] `MemoryStore.listRecallCandidates` 与 `MemoryStore.listUserGroupByGroup` 统一复用 `_getMemoriesByIds`，原有 `status === 'active'`、有效期及作用域过滤结果保持不变，不改动归档索引清理策略。
- [x] 在 `test/memoryV2.test.js` 补充行为测试：验证空 ID 数组不调 `mGet`、重复 ID 去重、200 条整批与 201 条跨批分片调用 `mGet`（不触发逐条 `get`）、`null` 与损坏 JSON 静默跳过，以及无 `mGet` 的精简 Redis mock 正常降级且结果一致。
- [x] 修改的 `.js`/`.mjs` 文件通过 `node --check`（不对 `.ts` 文件执行 `node --check`），且 `npm run check` 与 `npm run test:memory` 均全绿（`test:memory` 位于 `CHECK_EXCLUDED`，须显式运行）。

## Comments

- **实现与测试验证**：同步更新 `utils/openai/chatgpt-api.js` 与 `.ts` 的 `_buildMessages` 线性化组装；在 `utils/memory/store.js` 抽出 `_getMemoriesByIds(ids)` 并由 `listRecallCandidates` / `listUserGroupByGroup` 复用；新增 `test/buildMessagesPerf.test.mjs` 并挂入 `test:latency`，在 `test/memoryV2.test.js` 补充批量读取测试。`npm.cmd run test:latency`（17/17 pass）、`test/memoryV2.test.js`（99/99 pass）与 `npm.cmd run check` 全绿；显式执行 `npm.cmd run test:memory`（121/123 pass，仅 2 项既有无关失败：`test/atGraph.test.mjs` 缺宿主 `art-template`、`test/memoryProvider.test.js` 旧锅巴文案断言）。
- **双轴审查修复**：首轮 Standards 审查指出 `test/buildMessagesPerf.test.mjs` 绝对耗时阈值 `t1000 < 200` 与单次采样易受抖动误报（Major）及 1 处英文注释（Minor）；Spec 与 Standards 另指出 `_getMemoriesByIds` 遇到 `mGet` 返回非数组或合法 JSON `"null"` 时与降级路径不一致（Minor）。已改为 7 轮成对采样中位数校验、中文注释、`mGet` 非数组记录 `[MemoryV2]` 告警并降级逐条读、统一 `parsed && typeof parsed === 'object'` 守卫并补测，复测 `npm.cmd run check` 与 `test/memoryV2.test.js` 全绿。
