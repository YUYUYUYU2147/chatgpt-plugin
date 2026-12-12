# 01: 未开工具箱跳过判图并加固 `isImage` 流式魔数嗅探

**What to build:** 未开启锅巴「工具箱」（`config.enableToolbox`）时，回复正文中的 URL 不再触发 `isImage` 外部请求；开启工具箱时，仅探测 `https?://` 链接，并将 `isImage(link)` 抽离至独立轻量模块 `utils/imageSniff.js`（`utils/common.js` 保留再导出），补齐严格私网/回环与 DNS-pinning 安全边界、禁用自动重定向、3 秒超时、代理透传与流式读取至多前 4 字节魔数即终止流的能力，彻底避免死链或大文件卡死消息发送。

**Blocked by:** None (可立即开工)

**Status:** done

## Acceptance Criteria

- [x] `apps/chat.js` 在 `config.enableToolbox` 为假时完全跳过 `responseUrls` 的 `isImage` 探测（`renderImage` 依赖 `cacheContent`，后者入口已按 `enableToolbox` 门控，跳过不影响渲染），同时保留来自引用项 `quotemessage` 中既有 `quote.imageLink` 的收录行为；且 `apps/chat.js` 保持从 `../utils/common.js` 导入 `isImage`，不破坏既有 `mock.module('../utils/common.js')` 单测。
- [x] `apps/chat.js` 在 `config.enableToolbox` 为真时，提取回复 URL 的正则仅匹配 `https?://`，不再匹配 `ftp://` 与 `file://`。
- [x] 将 `isImage(link, options)` 抽离至独立轻量模块 `utils/imageSniff.js`（默认 `fetchFn = node-fetch`，默认代理读 `Config.proxy`，支持可选 `fetchFn` / `proxy` / `dnsLookup` 依赖注入，避免单测直接导入重依赖 `utils/common.js`），并在 `utils/common.js` 保留 `export { isImage } from './imageSniff.js'` 再导出。
- [x] `isImage` 安全与代理边界对齐 `AGENTS.md` 与 `docs/agent-guides/tools.md`：
  - 所有模式均拒绝非 `https?://` 与不安全主机名/字面量 IP：含 `localhost`、`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.168.0.0/16`、纯数字/`0x` 整数 IPv4，以及 128 位解析后的 IPv6 `::`/`::1`、`fc00::/7`、`fe80::/10`、`fec0::/10`、`ff00::/8`、`64:ff9b:1::/48`、IPv4-mapped/compatible 十六进制绕过（如 `::ffff:7f00:1`、`::7f00:1`）；
  - 未配置 `proxy`（直连模式）时在 `utils/imageSniff.js` 内独立实现并对齐 `resolveSafeRemoteMediaUrl` + `createPinnedAgent` 的 DNS 解析私网校验与目标 IP 固定口径，**禁止**导入 `utils/paimonFuction.js`（避免引入循环依赖环与 `isTrustedMediaHost` 豁免）；显式配置 `proxy` 时（与 DNS-pinning 互斥）在静态校验通过后经 `utils/proxy.js` 的 `getProxy()(proxy)` 生成 `agent` 透传给 `fetchFn`（不直调硬编码全局配置的 `newFetch`）；
  - 请求均设置 `redirect: 'manual'` 与 3 秒超时（`AbortSignal.timeout(3000)`），`fetch` 与流读取处于同一 `try` 块中。
- [x] 流式嗅探与资源释放闭环：非 2xx 响应、无 `response.body` 或 `< 2` 字节短流/空流均释放流并返回 `false`；2xx 响应循环读取流分片，每块仅按需 `subarray` 截取至多 `4 - collected` 字节，累积满 4 字节或流结束即退出，并在 `finally` 中强制终止流（Web `ReadableStream` 调 `reader.cancel()` + `reader.releaseLock()`；Node `Readable` 挂空 `error` 监听并调 `body.destroy()`），不再调用 `response.arrayBuffer()`；按精确字节前缀判定魔数（JPEG 前 2 字节 `ffd8`、PNG 前 4 字节 `89504e47`、GIF 前 4 字节 `47494638`）；任何超时或异常均返回 `false`。
- [x] 在 `test/` 下新增 `latencyHardening.test.mjs`（于 `package.json` 新增 `test:latency` 脚本并接入 `scripts.check`），覆盖协议过滤、私网/回环/IPv6-mapped/整数 IPv4/DNS 解析私网拦截、3 秒超时、非 2xx / 无 `body` / 短流释放、首块 1 字节 + 次块 3 字节分片流与超大首块截取、Node `Readable` 与 Web `ReadableStream` 双形态流 `finally` 终止、以及代理 `agent` 透传；在 `test/groupReplyChat.test.mjs` 补充验证 `enableToolbox: false` 时回复含 URL 不触发 `isImage` 外部请求。
- [x] 修改的 `.js`/`.mjs` 文件通过 `node --check`，且 `npm run check` 全绿。

## Comments

- **实现与测试验证**：新建 `utils/imageSniff.js` 与 `test/latencyHardening.test.mjs`，修改 `utils/common.js`、`apps/chat.js`、`package.json`、`test/groupReplyChat.test.mjs`。`npm.cmd run test:latency`（7/7 pass）、`npm.cmd run test:group-reply`（100/100 pass）与 `npm.cmd run check` 全绿。
- **双轴审查修复**：首轮 Standards + Spec 审查均定位 `utils/imageSniff.js` 中 `getProxy()(proxyUrl)` 位于 `try` 块外、非法 `proxy` 会同步抛错（Major）；已将 `agent` 构建整体纳入 `try/catch` 返回 `false`，并在 `test/latencyHardening.test.mjs` 补充非法 `proxy` 返回 `false`、省略 `options.proxy` 回退读取 `Config.proxy` 的断言及中文注释修正，复测 `npm.cmd run check` 全绿。
