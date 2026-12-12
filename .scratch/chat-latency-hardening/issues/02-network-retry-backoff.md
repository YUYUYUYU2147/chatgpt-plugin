# 02: 连接重试改为默认指数退避（2s → 4s → 8s）

**What to build:** 将四个渠道共用的连接重试函数 `fetchWithConnectionRetry` 的默认重试等待从固定 60 秒改为指数退避 `2s → 4s → 8s`（最多 3 次，总等待上限 14 秒），缩短上游网络瞬时抖动造成的回复延迟，同时兼容显式传入 `delayMs`（含 `0`）的既有调用方并兜住非法参数与等待中止边界。

**Blocked by:** 01: 未开工具箱跳过判图并加固 `isImage` 流式魔数嗅探（共用 `test:latency` 槽位与测试文件）

**Status:** done

## Acceptance Criteria

- [x] `utils/network-retry.js` 与 `utils/network-retry.ts` 同步更新：`fetchWithConnectionRetry` 默认 `maxRetries = 3`；当 `maxRetries <= 0` 时不重试且不触发 `onRetry`。
- [x] 当调用方显式传入有限非负数值型 `delayMs`（`typeof d === 'number' && Number.isFinite(d) && d >= 0`，**含 `0`**，不得用 `||` 吞掉 `0`）时，保持原固定间隔等待；未传或传入负数/`NaN`/`Infinity`/非数字时统一回退默认指数退避 `2000 * 2 ** (retry - 1)`（默认 3 次依次为 `2000ms`、`4000ms`、`8000ms`）。
- [x] 两种路径下 `onRetry({ error, retry, maxRetries, delayMs, url })` 收到的 `delayMs` 均等于本次实际等待毫秒数；`AbortError` / `signal.aborted` 或非连接错误立即抛出不重试，退避等待期间 `options.signal` 中止时立即 reject 且不再发起下一次请求。
- [x] 不新增锅巴配置项或修改外部配置结构。
- [x] 在 `test/` 下的 `latencyHardening.test.mjs`（由 `test:latency` 与 `scripts.check` 运行）补充行为测试，验证默认指数退避序列（`2000 → 4000 → 8000`）、显式 `delayMs: 0` 与正数覆盖兼容、非法 `delayMs`（负数/`NaN`/`Infinity`）回退指数退避、`maxRetries: 0` 不重试不触发 `onRetry`、`onRetry` 传出值与实际等待一致，以及退避等待期间 `AbortSignal` 中止不续发。
- [x] 修改的 `.js`/`.mjs` 文件通过 `node --check`（不对 `.ts` 文件执行 `node --check`），且 `npm run check` 全绿。

## Comments

- **实现与测试验证**：同步更新 `utils/network-retry.js` 与 `utils/network-retry.ts`（`resolveRetryDelayMs` 默认 `2000 * 2 ** (retry - 1)`，显式有限非负 `delayMs` 含 `0` 保持固定间隔，非法值回退指数退避）；在 `test/latencyHardening.test.mjs` 补齐 4 组退避与中止测试，并同步更新 `test/providerClients.test.mjs` 旧 `3×60s` 断言。`npm.cmd run test:latency`（11/11 pass）与 `npm.cmd run check` 全绿。
- **双轴审查结论**：Standards 与 Spec 双轴首轮均「无发现」，零 Blocker / 零 Major / 零 Minor 直接收敛。
