import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { Config } from '../utils/config.js'
import { isImage } from '../utils/imageSniff.js'
import { fetchWithConnectionRetry } from '../utils/network-retry.js'

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }]

function createWebStream(chunks, state = {}) {
  let index = 0
  state.cancelled = false
  state.reads = 0
  return new ReadableStream({
    pull(controller) {
      state.reads++
      if (index < chunks.length) {
        controller.enqueue(chunks[index++])
      } else {
        controller.close()
      }
    },
    cancel() {
      state.cancelled = true
    }
  })
}

function createNodeStream(chunks, state = {}) {
  let index = 0
  state.destroyed = false
  state.reads = 0
  const stream = new Readable({
    read() {
      state.reads++
      if (index < chunks.length) {
        this.push(chunks[index++])
      } else {
        this.push(null)
      }
    }
  })
  const origDestroy = stream.destroy.bind(stream)
  stream.destroy = (...args) => {
    state.destroyed = true
    return origDestroy(...args)
  }
  return stream
}

test('isImage 拒绝非 http/https 协议与非法 URL，不发起网络请求', async () => {
  let fetched = 0
  const fetchFn = async () => { fetched++; return { ok: true, status: 200 } }
  const badUrls = [
    '',
    'not-a-url',
    'ftp://example.com/a.png',
    'file:///etc/passwd',
    'data:image/png;base64,iVBORw0KGgo=',
    'javascript:alert(1)'
  ]
  for (const url of badUrls) {
    const result = await isImage(url, { fetchFn, proxy: '', dnsLookup: PUBLIC_DNS })
    assert.equal(result, false, `应拒绝 ${url}`)
  }
  assert.equal(fetched, 0)
})

test('isImage 拒绝不安全主机名、私网/回环 IPv4、整数 IPv4 及 128 位 IPv6 绕过', async () => {
  let fetched = 0
  const fetchFn = async () => { fetched++; return { ok: true, status: 200 } }
  const blockedUrls = [
    'http://localhost/a.png',
    'http://localhost./a.png',
    'http://sub.localhost/a.png',
    'http://0.0.0.0/a.png',
    'http://10.0.0.1/a.png',
    'http://100.64.0.1/a.png',
    'http://127.0.0.1/a.png',
    'http://169.254.169.254/latest/meta-data',
    'http://172.16.0.1/a.png',
    'http://192.168.1.1/a.png',
    'http://2130706433/a.png',
    'http://0x7f000001/a.png',
    'http://[::]/a.png',
    'http://[::1]/a.png',
    'http://[fc00::1]/a.png',
    'http://[fd12:3456::1]/a.png',
    'http://[fe80::1]/a.png',
    'http://[fec0::1]/a.png',
    'http://[ff02::1]/a.png',
    'http://[64:ff9b:1::1]/a.png',
    'http://[::ffff:7f00:1]/a.png',
    'http://[::7f00:1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://[::ffff:a9fe:a9fe]/a.png',
    'http://[64:ff9b::7f00:1]/a.png'
  ]
  for (const url of blockedUrls) {
    const result = await isImage(url, { fetchFn, proxy: '', dnsLookup: PUBLIC_DNS })
    assert.equal(result, false, `直连模式应拒绝 ${url}`)
    const proxyResult = await isImage(url, { fetchFn, proxy: 'http://127.0.0.1:7890', dnsLookup: PUBLIC_DNS })
    assert.equal(proxyResult, false, `代理模式静态校验也应拒绝 ${url}`)
  }
  assert.equal(fetched, 0)
})

test('isImage 直连模式校验 DNS 解析私网结果并将连接固定到已校验 IP', async () => {
  let fetched = 0
  const fetchFn = async () => { fetched++; return { ok: true, status: 200 } }

  // 解析到私网或混合含私网时均拒绝
  const privateCases = [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '10.1.2.3', family: 4 }],
    [{ address: '::ffff:7f00:1', family: 6 }],
    [{ address: '93.184.216.34', family: 4 }, { address: '192.168.0.1', family: 4 }]
  ]
  for (const records of privateCases) {
    const res = await isImage('https://evil.example/pic.png', {
      fetchFn,
      proxy: '',
      dnsLookup: async () => records
    })
    assert.equal(res, false)
  }
  assert.equal(fetched, 0)

  // 解析到公网 IP 时固定连接到该 IP 且设置 redirect: 'manual'
  let capturedOptions
  const okRes = await isImage('https://cdn.example/pic.png', {
    proxy: '',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchFn: async (_url, opts) => {
      capturedOptions = opts
      return {
        ok: true,
        status: 200,
        body: createWebStream([Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])])
      }
    }
  })
  assert.equal(okRes, true)
  assert.equal(capturedOptions.redirect, 'manual')
  assert.ok(capturedOptions.signal instanceof AbortSignal)
  assert.equal(typeof capturedOptions.agent?.options?.lookup, 'function')

  const pinned = await new Promise((resolve, reject) => {
    capturedOptions.agent.options.lookup('cdn.example', {}, (err, address, family) => {
      if (err) reject(err)
      else resolve({ address, family })
    })
  })
  assert.deepEqual(pinned, { address: '93.184.216.34', family: 4 })
})

test('isImage 显式配置代理时跳过直连 DNS 固定并透传代理 agent，非法代理返回 false', async (t) => {
  let dnsCalled = 0
  let capturedOptions
  const okRes = await isImage('https://cdn.example/pic.jpg', {
    proxy: 'http://127.0.0.1:7890',
    dnsLookup: async () => { dnsCalled++; return [{ address: '93.184.216.34', family: 4 }] },
    fetchFn: async (_url, opts) => {
      capturedOptions = opts
      return {
        ok: true,
        status: 200,
        body: createWebStream([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])])
      }
    }
  })
  assert.equal(okRes, true)
  assert.equal(dnsCalled, 0)
  assert.equal(capturedOptions.redirect, 'manual')
  assert.ok(capturedOptions.agent, '应传入代理 agent')
  assert.equal(capturedOptions.agent.proxy?.href, 'http://127.0.0.1:7890/')

  // 非法代理 URL 不得抛错，应返回 false 且不发起网络请求
  let badProxyFetched = 0
  const badRes = await isImage('https://cdn.example/pic.jpg', {
    proxy: 'not-a-valid-proxy',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => { badProxyFetched++; return { ok: true, status: 200 } }
  })
  assert.equal(badRes, false)
  assert.equal(badProxyFetched, 0)

  // 未传 options.proxy 时默认读取 Config.proxy（改内存对象避免写盘）
  const rawConfig = Config.getConfig()
  const prevProxy = rawConfig.proxy
  rawConfig.proxy = 'http://127.0.0.1:7891'
  t.after(() => { rawConfig.proxy = prevProxy })

  let defaultProxyOpts
  const defaultProxyRes = await isImage('https://cdn.example/default-proxy.jpg', {
    dnsLookup: async () => { dnsCalled++; return [{ address: '93.184.216.34', family: 4 }] },
    fetchFn: async (_url, opts) => {
      defaultProxyOpts = opts
      return {
        ok: true,
        status: 200,
        body: createWebStream([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0])])
      }
    }
  })
  assert.equal(defaultProxyRes, true)
  assert.equal(dnsCalled, 0)
  assert.equal(defaultProxyOpts.agent?.proxy?.href, 'http://127.0.0.1:7891/')
})

test('isImage 使用 3 秒 AbortSignal.timeout，fetch 或流读取超时均返回 false 并释放流', async (t) => {
  const timeoutArgs = []
  const origTimeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    timeoutArgs.push(ms)
    return origTimeout.call(AbortSignal, ms)
  })

  // 1) fetch 阶段超时
  const res1 = await isImage('https://cdn.example/slow.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
  })
  assert.equal(res1, false)
  assert.equal(timeoutArgs[0], 3000)

  // 2) 响应头已返回但 body 读取阶段超时（同一 try 块内）
  let cancelled = false
  const body = new ReadableStream({
    pull() {
      return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
    },
    cancel() {
      cancelled = true
    }
  })
  const res2 = await isImage('https://cdn.example/slow-body.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({ ok: true, status: 200, body })
  })
  assert.equal(res2, false)
  assert.equal(timeoutArgs[1], 3000)
  assert.equal(body.locked, false)
  assert.equal(cancelled, false) // 异常流已关闭，仅需确认 reader 锁已释放
})

test('isImage 处理非 2xx、无 body、空流与短流并正确释放流', async () => {
  // 非 2xx（Web ReadableStream）
  const webState = {}
  const webBody = createWebStream([Uint8Array.from([0x89, 0x50, 0x4e, 0x47])], webState)
  const r302 = await isImage('https://cdn.example/redirect.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({ ok: false, status: 302, body: webBody })
  })
  assert.equal(r302, false)
  assert.equal(webState.cancelled, true)

  // 非 2xx（Node Readable）
  const nodeState = {}
  const nodeBody = createNodeStream([Buffer.from([0x89, 0x50, 0x4e, 0x47])], nodeState)
  const r404 = await isImage('https://cdn.example/missing.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({ ok: false, status: 404, body: nodeBody })
  })
  assert.equal(r404, false)
  assert.equal(nodeState.destroyed, true)

  // 无 body
  const rNoBody = await isImage('https://cdn.example/nobody.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({ ok: true, status: 200, body: null })
  })
  assert.equal(rNoBody, false)

  // 空流与 1 字节短流（Web 流自然 EOF 后释放锁；Node 流 destroy）
  for (const chunks of [[], [Uint8Array.from([0xff])]]) {
    const body = createWebStream(chunks)
    const r = await isImage('https://cdn.example/short.jpg', {
      proxy: '',
      dnsLookup: PUBLIC_DNS,
      fetchFn: async () => ({ ok: true, status: 200, body })
    })
    assert.equal(r, false)
    assert.equal(body.locked, false)
  }
  const shortNodeState = {}
  const shortNodeBody = createNodeStream([Buffer.from([0xff])], shortNodeState)
  const rShortNode = await isImage('https://cdn.example/short-node.jpg', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({ ok: true, status: 200, body: shortNodeBody })
  })
  assert.equal(rShortNode, false)
  assert.equal(shortNodeState.destroyed, true)
})

test('isImage 流式识别分片流（1+3 字节）与超大首块魔数，不调 arrayBuffer 并在 finally 终止双形态流', async () => {
  // 1) Web ReadableStream：首块 1 字节 + 次块 3 字节识别 PNG / GIF / JPEG，拒绝非图片
  const cases = [
    { name: 'PNG', chunks: [Uint8Array.from([0x89]), Uint8Array.from([0x50, 0x4e, 0x47]), Uint8Array.from([0x0d, 0x0a])], expected: true, expectCancel: true },
    { name: 'GIF', chunks: [Uint8Array.from([0x47]), Uint8Array.from([0x49, 0x46, 0x38]), Uint8Array.from([0x39, 0x61])], expected: true, expectCancel: true },
    { name: 'JPEG', chunks: [Uint8Array.from([0xff]), Uint8Array.from([0xd8, 0xff, 0xe0]), Uint8Array.from([0x00, 0x10])], expected: true, expectCancel: true },
    { name: 'JPEG-2bytes', chunks: [Uint8Array.from([0xff]), Uint8Array.from([0xd8])], expected: true, expectCancel: false },
    { name: 'HTML', chunks: [Uint8Array.from([0x3c]), Uint8Array.from([0x21, 0x44, 0x4f]), Uint8Array.from([0x43, 0x54])], expected: false, expectCancel: true }
  ]
  for (const item of cases) {
    const st = {}
    const body = createWebStream(item.chunks, st)
    let arrayBufferCalled = 0
    const res = await isImage(`https://cdn.example/${item.name}`, {
      proxy: '',
      dnsLookup: PUBLIC_DNS,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        body,
        arrayBuffer: async () => { arrayBufferCalled++; return new ArrayBuffer(0) }
      })
    })
    assert.equal(res, item.expected, `${item.name} 判定不符`)
    assert.equal(arrayBufferCalled, 0)
    if (item.expectCancel) {
      assert.equal(st.cancelled, true, `${item.name} Web 流应在 finally 中 cancel`)
    }
    assert.equal(body.locked, false, `${item.name} Web 流 reader 锁应释放`)
  }

  // 2) Node Readable：超大首块（1 MiB）按需截取并立即 destroy，不读后续分片
  const bigChunk = Buffer.alloc(1024 * 1024)
  bigChunk[0] = 0x89
  bigChunk[1] = 0x50
  bigChunk[2] = 0x4e
  bigChunk[3] = 0x47
  const nodeState = {}
  const nodeBody = createNodeStream([bigChunk, Buffer.alloc(1024 * 1024), Buffer.alloc(1024 * 1024)], nodeState)
  const resNode = await isImage('https://cdn.example/huge.png', {
    proxy: '',
    dnsLookup: PUBLIC_DNS,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      body: nodeBody,
      arrayBuffer: async () => { throw new Error('不应调用 arrayBuffer') }
    })
  })
  assert.equal(resNode, true)
  assert.equal(nodeState.destroyed, true, 'Node Readable 应在 finally 中 destroy')
  // 验证 destroy 后即使触发 error 事件也不会抛出未捕获异常
  nodeBody.emit('error', new Error('late stream error'))
})

function createConnectionError(code = 'ECONNRESET', message = 'socket hang up') {
  const err = new Error(message)
  err.code = code
  return err
}

function mockImmediateSetTimeout(t) {
  const scheduledDelays = []
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    scheduledDelays.push(ms)
    const token = { cancelled: false }
    queueMicrotask(() => {
      if (!token.cancelled) fn(...args)
    })
    return token
  })
  t.mock.method(globalThis, 'clearTimeout', (token) => {
    if (token && typeof token === 'object') token.cancelled = true
  })
  return scheduledDelays
}

test('fetchWithConnectionRetry 默认按 2000 → 4000 → 8000 指数退避重试最多 3 次，且 onRetry 与实际等待一致', async (t) => {
  const scheduledDelays = mockImmediateSetTimeout(t)
  const retryEvents = []
  const err = createConnectionError()
  let attempts = 0

  await assert.rejects(
    () => fetchWithConnectionRetry(
      async () => {
        attempts++
        throw err
      },
      'https://api.example/v1/chat',
      {},
      {
        onRetry: (ctx) => retryEvents.push(ctx)
      }
    ),
    (caught) => caught === err
  )

  assert.equal(attempts, 4)
  assert.deepEqual(scheduledDelays, [2000, 4000, 8000])
  assert.deepEqual(
    retryEvents.map(({ retry, maxRetries, delayMs, url, error }) => ({ retry, maxRetries, delayMs, url, error })),
    [
      { retry: 1, maxRetries: 3, delayMs: 2000, url: 'https://api.example/v1/chat', error: err },
      { retry: 2, maxRetries: 3, delayMs: 4000, url: 'https://api.example/v1/chat', error: err },
      { retry: 3, maxRetries: 3, delayMs: 8000, url: 'https://api.example/v1/chat', error: err }
    ]
  )
})

test('fetchWithConnectionRetry 显式传入有限非负 delayMs（含 0）保持固定间隔，非法值回退指数退避', async (t) => {
  const scheduledDelays = mockImmediateSetTimeout(t)

  // 1) 显式 delayMs: 0 不被吞掉
  const zeroRetryDelays = []
  let zeroAttempts = 0
  const okResult = await fetchWithConnectionRetry(
    async () => {
      zeroAttempts++
      if (zeroAttempts <= 2) throw createConnectionError('ETIMEDOUT')
      return { ok: true }
    },
    'https://api.example/zero',
    {},
    {
      maxRetries: 2,
      delayMs: 0,
      onRetry: ({ delayMs }) => zeroRetryDelays.push(delayMs)
    }
  )
  assert.deepEqual(okResult, { ok: true })
  assert.equal(zeroAttempts, 3)
  assert.deepEqual(scheduledDelays.splice(0), [0, 0])
  assert.deepEqual(zeroRetryDelays, [0, 0])

  // 2) 显式正数 delayMs 保持固定间隔
  const fixedRetryDelays = []
  await assert.rejects(() => fetchWithConnectionRetry(
    async () => { throw createConnectionError() },
    'https://api.example/fixed',
    {},
    {
      maxRetries: 2,
      delayMs: 250,
      onRetry: ({ delayMs }) => fixedRetryDelays.push(delayMs)
    }
  ))
  assert.deepEqual(scheduledDelays.splice(0), [250, 250])
  assert.deepEqual(fixedRetryDelays, [250, 250])

  // 3) 非法 delayMs（负数 / NaN / Infinity / 非数字）统一回退指数退避
  const invalidDelays = [-1, -500, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '500', null]
  for (const badDelay of invalidDelays) {
    const observedRetryDelays = []
    await assert.rejects(() => fetchWithConnectionRetry(
      async () => { throw createConnectionError() },
      'https://api.example/invalid',
      {},
      {
        maxRetries: 3,
        delayMs: badDelay,
        onRetry: ({ delayMs }) => observedRetryDelays.push(delayMs)
      }
    ))
    assert.deepEqual(scheduledDelays.splice(0), [2000, 4000, 8000], `delayMs=${String(badDelay)} 应回退指数退避`)
    assert.deepEqual(observedRetryDelays, [2000, 4000, 8000], `delayMs=${String(badDelay)} onRetry 传出值应一致`)
  }
})

test('fetchWithConnectionRetry 在 maxRetries <= 0、非连接错误、AbortError 或已中止 signal 时不重试不触发 onRetry', async (t) => {
  const scheduledDelays = mockImmediateSetTimeout(t)

  // maxRetries: 0 与负数
  for (const maxRetries of [0, -1]) {
    let attempts = 0
    let onRetryCalls = 0
    await assert.rejects(() => fetchWithConnectionRetry(
      async () => { attempts++; throw createConnectionError() },
      'https://api.example/no-retry',
      {},
      { maxRetries, onRetry: () => { onRetryCalls++ } }
    ))
    assert.equal(attempts, 1)
    assert.equal(onRetryCalls, 0)
  }

  // 非连接错误
  {
    let attempts = 0
    let onRetryCalls = 0
    const bizErr = new Error('HTTP 400 Bad Request')
    await assert.rejects(
      () => fetchWithConnectionRetry(
        async () => { attempts++; throw bizErr },
        'https://api.example/biz-err',
        {},
        { onRetry: () => { onRetryCalls++ } }
      ),
      (caught) => caught === bizErr
    )
    assert.equal(attempts, 1)
    assert.equal(onRetryCalls, 0)
  }

  // AbortError
  {
    let attempts = 0
    let onRetryCalls = 0
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    await assert.rejects(
      () => fetchWithConnectionRetry(
        async () => { attempts++; throw abortErr },
        'https://api.example/abort-err',
        {},
        { onRetry: () => { onRetryCalls++ } }
      ),
      (caught) => caught === abortErr
    )
    assert.equal(attempts, 1)
    assert.equal(onRetryCalls, 0)
  }

  // signal 已处于 aborted 状态
  {
    const controller = new AbortController()
    controller.abort(new Error('already aborted'))
    let attempts = 0
    let onRetryCalls = 0
    const connErr = createConnectionError()
    await assert.rejects(
      () => fetchWithConnectionRetry(
        async () => { attempts++; throw connErr },
        'https://api.example/aborted-signal',
        { signal: controller.signal },
        { onRetry: () => { onRetryCalls++ } }
      ),
      (caught) => caught === connErr
    )
    assert.equal(attempts, 1)
    assert.equal(onRetryCalls, 0)
  }

  assert.deepEqual(scheduledDelays, [])
})

test('fetchWithConnectionRetry 退避等待期间 AbortSignal 中止立即 reject 且不再续发请求', async () => {
  const controller = new AbortController()
  const abortReason = new Error('cancelled during backoff')
  let attempts = 0
  const retryDelays = []

  const startedAt = Date.now()
  await assert.rejects(
    () => fetchWithConnectionRetry(
      async () => {
        attempts++
        throw createConnectionError()
      },
      'https://api.example/abort-wait',
      { signal: controller.signal },
      {
        onRetry: ({ delayMs }) => {
          retryDelays.push(delayMs)
          queueMicrotask(() => controller.abort(abortReason))
        }
      }
    ),
    (caught) => caught === abortReason
  )
  const elapsedMs = Date.now() - startedAt

  assert.equal(attempts, 1)
  assert.deepEqual(retryDelays, [2000])
  assert.ok(elapsedMs < 500, `应在中止后立即退出，实际耗时 ${elapsedMs}ms`)
})
