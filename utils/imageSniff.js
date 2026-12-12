import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fetch from 'node-fetch'
import { Config } from './config.js'
import { getProxy } from './proxy.js'

const SNIFF_BYTES = 4
const DEFAULT_TIMEOUT_MS = 3000

const IPV4_DISALLOWED_BLOCKS = [
  (a) => a === 0, // 0.0.0.0/8 未指定
  (a) => a === 10, // 10.0.0.0/8 私网 A
  (a, b) => a === 100 && b >= 64 && b <= 127, // 100.64.0.0/10 CGNAT
  (a) => a === 127, // 127.0.0.0/8 回环
  (a, b) => a === 169 && b === 254, // 169.254.0.0/16 链路本地与云元数据
  (a, b) => a === 172 && b >= 16 && b <= 31, // 172.16.0.0/12 私网 B
  (a, b) => a === 192 && b === 168, // 192.168.0.0/16 私网 C
  (a, b) => a === 198 && (b === 18 || b === 19), // 198.18.0.0/15 benchmark
  (a) => a >= 224 // 组播与保留段
]

/**
 * 将 IPv6 文本按 128 位解析为 8 个 16 位分组（支持 `::` 压缩、末尾点分 IPv4 与 zone id）
 *
 * @param {string} address
 * @returns {number[]|null}
 */
function parseIpv6Groups(address) {
  let text = address.toLowerCase()
  const zoneIndex = text.indexOf('%')
  if (zoneIndex >= 0) text = text.slice(0, zoneIndex)
  if (text.indexOf('::') !== text.lastIndexOf('::')) return null

  const parseSegment = (segment) => {
    if (!segment) return []
    const groups = []
    for (const part of segment.split(':')) {
      if (!part) return null
      if (part.includes('.')) {
        const nums = part.split('.').map(Number)
        if (nums.length !== 4 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        groups.push((nums[0] << 8) | nums[1], (nums[2] << 8) | nums[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null
        groups.push(parseInt(part, 16))
      }
    }
    return groups
  }

  const doubleColon = text.indexOf('::')
  if (doubleColon < 0) {
    const groups = parseSegment(text)
    return groups && groups.length === 8 ? groups : null
  }

  const head = parseSegment(text.slice(0, doubleColon))
  const tail = parseSegment(text.slice(doubleColon + 2))
  if (!head || !tail) return null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null
  return [...head, ...new Array(fill).fill(0), ...tail]
}

function isDisallowedIpv4(address) {
  const [a, b] = address.split('.').map(Number)
  return IPV4_DISALLOWED_BLOCKS.some((test) => test(a, b))
}

/**
 * 提取 IPv6 中内嵌的 IPv4（IPv4-mapped / IPv4-compatible / WKP NAT64）
 *
 * @param {number[]|null} groups
 * @returns {string|null}
 */
function embeddedIpv4(groups) {
  if (!groups || groups.length !== 8) return null
  const mappedOrCompat = groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0)
  const nat64 = groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)
  if (!mappedOrCompat && !nat64) return null
  return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
}

/**
 * 判断 IP 是否属于私网、回环、链路本地、保留或组播地址
 *
 * @param {string} address
 * @returns {boolean}
 */
function isDisallowedIpAddress(address) {
  const version = net.isIP(address)
  if (version === 4) return isDisallowedIpv4(address)
  if (version !== 6) return true

  const groups = parseIpv6Groups(address)
  if (!groups) return true

  const isUnspecified = groups.every((g) => g === 0)
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
  if (isUnspecified || isLoopback) return true

  const embedded = embeddedIpv4(groups)
  if (embedded) return isDisallowedIpv4(embedded)

  if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((groups[0] & 0xffc0) === 0xfec0) return true // fec0::/10 已废弃 site-local
  if ((groups[0] & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if ((groups[0] & 0xff00) === 0xff00) return true // ff00::/8 组播
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0x0001) return true // 64:ff9b:1::/48 local-use NAT64
  return false
}

/**
 * 创建将域名固定解析到已校验 IP 的 agent，防止建连阶段发生 DNS rebinding
 *
 * @param {string} protocol
 * @param {{ address: string, family: number }} target
 * @returns {http.Agent}
 */
function createPinnedAgent(protocol, { address, family }) {
  const lookup = (hostname, options, callback) => {
    const done = typeof options === 'function' ? options : callback
    const lookupOptions = typeof options === 'function' ? {} : options
    if (lookupOptions?.all) return done(null, [{ address, family }])
    return done(null, address, family)
  }
  return protocol === 'https:' ? new https.Agent({ lookup }) : new http.Agent({ lookup })
}

function isUnsafeStaticHostname(hostname) {
  const normalized = hostname.replace(/\.+$/, '')
  if (!normalized) return true
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
  const literal = net.isIP(normalized)
  if (literal) return isDisallowedIpAddress(normalized)
  // 保守拒绝纯数字或 0x 整数 IPv4 写法
  if (/^\d+$/.test(normalized) || /^0x[0-9a-f]+$/i.test(normalized)) return true
  return false
}

async function releaseBody(body) {
  if (!body) return
  if (typeof body.getReader === 'function') {
    if (typeof body.cancel === 'function') {
      try {
        await body.cancel()
      } catch {
        // 忽略已关闭或中止的流取消异常
      }
    }
    return
  }
  if (typeof body.on === 'function') {
    body.on('error', () => {})
  }
  if (typeof body.destroy === 'function') {
    body.destroy()
  }
}

async function readLeadingBytes(body) {
  const header = new Uint8Array(SNIFF_BYTES)
  let collected = 0

  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      while (collected < SNIFF_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        const chunk = value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        const take = Math.min(SNIFF_BYTES - collected, chunk.byteLength)
        header.set(chunk.subarray(0, take), collected)
        collected += take
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        // 忽略已结束或中止流的 cancel 异常
      }
      try {
        reader.releaseLock()
      } catch {
        // 忽略释放锁时的异常
      }
    }
    return { header, collected }
  }

  if (typeof body[Symbol.asyncIterator] === 'function') {
    try {
      for await (const rawChunk of body) {
        if (!rawChunk) continue
        const chunk = typeof rawChunk === 'string'
          ? Buffer.from(rawChunk)
          : rawChunk instanceof Uint8Array
            ? rawChunk
            : Buffer.from(rawChunk)
        if (chunk.byteLength === 0) continue
        const take = Math.min(SNIFF_BYTES - collected, chunk.byteLength)
        header.set(chunk.subarray(0, take), collected)
        collected += take
        if (collected >= SNIFF_BYTES) break
      }
    } finally {
      if (typeof body.on === 'function') {
        body.on('error', () => {})
      }
      if (typeof body.destroy === 'function') {
        body.destroy()
      }
    }
    return { header, collected }
  }

  await releaseBody(body)
  return { header, collected: 0 }
}

function matchesImageMagic(header, collected) {
  if (collected < 2) return false
  // JPEG: FF D8
  if (header[0] === 0xff && header[1] === 0xd8) return true
  if (collected < 4) return false
  // PNG: 89 50 4E 47
  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return true
  // GIF: 47 49 46 38 ("GIF8")
  if (header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38) return true
  return false
}

/**
 * 流式嗅探远程链接是否为图片（JPEG / PNG / GIF）
 *
 * 仅允许 http/https，拦截私网/回环地址，禁用自动重定向并设 3 秒超时；
 * 直连模式下执行 DNS 解析私网校验与连接 IP 固定，显式配置代理时互斥走代理 agent；
 * 仅读取至多前 4 字节魔数即终止响应流。
 *
 * @param {string} link
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchFn]
 * @param {string} [options.proxy]
 * @param {typeof dns.lookup} [options.dnsLookup]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<boolean>}
 */
export async function isImage(link, options = {}) {
  if (typeof link !== 'string' || !link) return false

  let parsed
  try {
    parsed = new URL(link)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (isUnsafeStaticHostname(hostname)) {
    return false
  }

  const fetchFn = options.fetchFn || fetch
  const dnsLookup = options.dnsLookup || dns.lookup
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const rawProxy = options.proxy !== undefined ? options.proxy : Config.proxy
  const proxyUrl = typeof rawProxy === 'string' ? rawProxy.trim() : ''

  try {
    let agent
    if (proxyUrl) {
      // 代理模式与直连 DNS 固定互斥：代理侧 DNS 无法由本机固定
      agent = getProxy()(proxyUrl)
    } else {
      const literal = net.isIP(hostname)
      let target
      if (literal) {
        target = { address: hostname, family: literal }
      } else {
        const resolved = await dnsLookup(hostname, { all: true })
        if (!Array.isArray(resolved) || resolved.length === 0) return false
        for (const item of resolved) {
          if (!item?.address || isDisallowedIpAddress(item.address)) {
            return false
          }
        }
        const first = resolved[0]
        target = {
          address: first.address,
          family: first.family || net.isIP(first.address)
        }
      }
      agent = createPinnedAgent(parsed.protocol, target)
    }

    const response = await fetchFn(link, {
      agent,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    })
    const isSuccess = typeof response?.status === 'number'
      ? (response.status >= 200 && response.status < 300)
      : Boolean(response?.ok)
    if (!isSuccess || !response?.body) {
      await releaseBody(response?.body)
      return false
    }
    const { header, collected } = await readLeadingBytes(response.body)
    return matchesImageMagic(header, collected)
  } catch {
    return false
  }
}
