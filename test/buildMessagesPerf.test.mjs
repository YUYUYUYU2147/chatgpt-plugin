import { test } from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { ChatGPTAPI } from '../utils/openai/chatgpt-api.js'

function createApi(storeMap, overrides = {}) {
  return new ChatGPTAPI({
    apiKey: 'test-key',
    systemMessage: '系统提示词：保持简洁准确。',
    maxModelTokens: 2000000,
    maxResponseTokens: 4096,
    chatgptBlockCount: 0,
    fetch: async () => { throw new Error('测试不应触发网络请求') },
    getMessageById: async (id) => storeMap.get(id),
    upsertMessage: async (msg) => { storeMap.set(msg.id, msg) },
    ...overrides
  })
}

/**
 * 构造含普通对话与工具链（assistant + 2 条 tool）的混合历史链，返回末条历史 ID。
 */
function buildMixedHistory(totalMessages) {
  const store = new Map()
  let parentId
  let count = 0
  let seq = 0

  while (count < totalMessages) {
    // 每 5 条中插入一段完整工具链（assistant + 2 tool = 3 条），剩余为普通 user/assistant
    if (count + 3 <= totalMessages && seq % 2 === 1) {
      const assistantId = `msg_${++count}`
      const callId1 = `call_${seq}_1`
      const callId2 = `call_${seq}_2`
      store.set(assistantId, {
        id: assistantId,
        role: 'assistant',
        parentMessageId: parentId,
        text: '',
        originalContent: null,
        toolCalls: [
          { id: callId1, type: 'function', function: { name: 'search_docs', arguments: JSON.stringify({ q: `查询关键词_${seq}_alpha`, limit: 5 }) } },
          { id: callId2, type: 'function', function: { name: 'fetch_detail', arguments: JSON.stringify({ id: `item_${seq}`, verbose: true }) } }
        ]
      })
      parentId = assistantId

      const tool1Id = `msg_${++count}`
      store.set(tool1Id, {
        id: tool1Id,
        role: 'tool',
        parentMessageId: parentId,
        toolCallId: callId1,
        text: `工具返回一：第 ${seq} 轮检索结果摘要，包含中文描述与 English payload metadata ${'x'.repeat(80)}`
      })
      parentId = tool1Id

      const tool2Id = `msg_${++count}`
      store.set(tool2Id, {
        id: tool2Id,
        role: 'tool',
        parentMessageId: parentId,
        toolCallId: callId2,
        text: `工具返回二：第 ${seq} 轮详情字段说明与校验摘要 ${'y'.repeat(80)}`
      })
      parentId = tool2Id
    } else {
      const role = count % 2 === 0 ? 'user' : 'assistant'
      const id = `msg_${++count}`
      store.set(id, {
        id,
        role,
        parentMessageId: parentId,
        text: `第 ${count} 条${role}历史消息：用于验证长历史线性组装性能与顺序稳定性 ${'z'.repeat(80)}`
      })
      parentId = id
    }
    seq++
  }

  return { store, tailId: parentId }
}

/** 独立估算函数（不复用被测模块内部函数），用于核对 numTokens 准确性 */
function expectedTokensForText(text) {
  if (!text) return 0
  const cjk = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length
  return Math.ceil(cjk * 1.2 + (text.length - cjk) / 4)
}

function expectedTokensForMessage(msg) {
  let tokens = 4
  if (typeof msg.content === 'string') {
    tokens += expectedTokensForText(msg.content)
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part?.type === 'text') tokens += expectedTokensForText(part.text ?? '')
      else if (part?.type === 'image_url') tokens += 1500
    }
  }
  for (const field of ['function_call', 'tool_calls', 'tool_call_id', 'name']) {
    if (msg[field] != null) tokens += expectedTokensForText(JSON.stringify(msg[field]))
  }
  return tokens
}

function sumExpectedTokens(messages) {
  return messages.reduce((acc, m) => acc + expectedTokensForMessage(m), 0)
}

test('_buildMessages 长历史（200 条 vs 1000 条含工具链）呈线性耗时，不发生平方级退化', async () => {
  const { store: store200, tailId: tail200 } = buildMixedHistory(200)
  const { store: store1000, tailId: tail1000 } = buildMixedHistory(1000)

  const api200 = createApi(store200)
  const api1000 = createApi(store1000)

  const current200 = [{ id: 'cur_200', role: 'user', parentMessageId: tail200, text: '当前提问 200' }]
  const current1000 = [{ id: 'cur_1000', role: 'user', parentMessageId: tail1000, text: '当前提问 1000' }]

  // 预热 JIT
  const res200Warm = await api200._buildMessages(current200, {}, {})
  const res1000Warm = await api1000._buildMessages(current1000, {}, {})
  assert.equal(res200Warm.trimInfo.keptHistoryMessages, 200)
  assert.equal(res1000Warm.trimInfo.keptHistoryMessages, 1000)
  assert.equal(res1000Warm.messages.length, 1002) // system + 1000 条历史 + 当前轮

  // 200 条跑 5 次总消息量与 1000 条跑 1 次相等（均为 1000 条）：
  // 线性复杂度下 t1000 / t200x5 接近 1；平方复杂度下接近 5。
  // 多轮成对采样取中位数，避免单次耗时仅数毫秒时因 GC 或系统负载抖动产生偶发假红。
  const rounds = 7
  const samples200x5 = []
  const samples1000 = []
  for (let r = 0; r < rounds; r++) {
    const t200Start = performance.now()
    for (let i = 0; i < 5; i++) {
      await api200._buildMessages(current200, {}, {})
    }
    samples200x5.push(performance.now() - t200Start)

    const t1000Start = performance.now()
    await api1000._buildMessages(current1000, {}, {})
    samples1000.push(performance.now() - t1000Start)
  }

  const median = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b)
    return sorted[Math.floor(sorted.length / 2)]
  }
  const median200x5 = median(samples200x5)
  const median1000 = median(samples1000)
  const ratio = median1000 / Math.max(median200x5, 1)
  assert.ok(
    ratio < 2.8,
    `1000 条中位耗时(${median1000.toFixed(2)}ms)相对 200 条×5 次中位耗时(${median200x5.toFixed(2)}ms)倍率为 ${ratio.toFixed(2)}x，疑似存在 O(N^2) 退化`
  )
})

test('_buildMessages 保持普通历史与工具链内部 [assistant, ...tools] 正序且 numTokens 精确', async () => {
  const store = new Map()
  store.set('u1', { id: 'u1', role: 'user', text: '帮我查天气' })
  store.set('a1', {
    id: 'a1',
    role: 'assistant',
    parentMessageId: 'u1',
    text: '',
    originalContent: null,
    toolCalls: [
      { id: 'tc_1', type: 'function', function: { name: 'weather', arguments: '{"city":"上海"}' } },
      { id: 'tc_2', type: 'function', function: { name: 'aqi', arguments: '{"city":"上海"}' } }
    ]
  })
  store.set('t1', { id: 't1', role: 'tool', parentMessageId: 'a1', toolCallId: 'tc_1', text: '晴 25C' })
  store.set('t2', { id: 't2', role: 'tool', parentMessageId: 't1', toolCallId: 'tc_2', text: 'AQI 35' })
  store.set('a2', { id: 'a2', role: 'assistant', parentMessageId: 't2', text: '上海今天晴，25度，空气优。' })

  const api = createApi(store, { systemMessage: '你是助手' })
  const current = [{ id: 'u2', role: 'user', parentMessageId: 'a2', text: '明天呢？' }]
  const { messages, numTokens, trimInfo } = await api._buildMessages(current, {}, {})

  assert.deepEqual(
    messages.map(m => m.role === 'tool' ? `tool:${m.tool_call_id}` : m.role),
    ['system', 'user', 'assistant', 'tool:tc_1', 'tool:tc_2', 'assistant', 'user']
  )
  assert.equal(messages[1].content, '帮我查天气')
  assert.equal(messages[5].content, '上海今天晴，25度，空气优。')
  assert.equal(messages[6].content, '明天呢？')
  assert.equal(trimInfo.keptHistoryMessages, 5)
  assert.equal(trimInfo.keptToolChainCount, 1)
  assert.equal(trimInfo.trimmed, false)
  assert.equal(numTokens, sumExpectedTokens(messages))
})

test('_buildMessages 首轮即超预算时保底返回当前轮与对应 numTokens', async () => {
  const store = new Map()
  store.set('old_u', { id: 'old_u', role: 'user', text: '很早的历史消息' })

  const api = createApi(store, {
    systemMessage: '系统提示',
    maxModelTokens: 60,
    maxResponseTokens: 40 // promptBudget = 20
  })
  const current = [{ id: 'cur', role: 'user', parentMessageId: 'old_u', text: '这是一条本身就超过 20 token 预算的当前轮消息内容。' }]
  const { messages, numTokens, trimInfo } = await api._buildMessages(current, {}, {})

  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'system')
  assert.equal(messages[1].content, current[0].text)
  assert.equal(trimInfo.stopReason, 'budget')
  assert.equal(trimInfo.keptHistoryMessages, 0)
  assert.equal(trimInfo.attemptedHistoryMessages, 0)
  assert.equal(trimInfo.trimmed, false)
  assert.equal(numTokens, sumExpectedTokens(messages))
})

test('_buildMessages 跳过 invalid_tool_chain 与 skip_unsupported_parent 时不累加其 token', async () => {
  const store = new Map()
  store.set('u1', { id: 'u1', role: 'user', text: '有效最早消息' })
  // 不支持的旧 function 角色
  store.set('fn1', { id: 'fn1', role: 'function', parentMessageId: 'u1', text: '会被跳过的超长旧函数返回'.repeat(20) })
  // 损坏的工具链：assistant 没有 toolCalls
  store.set('bad_a', { id: 'bad_a', role: 'assistant', parentMessageId: 'fn1', text: '没有工具调用的回复'.repeat(20) })
  store.set('bad_t', { id: 'bad_t', role: 'tool', parentMessageId: 'bad_a', toolCallId: 'tc_bad', text: '孤立工具返回'.repeat(20) })
  store.set('a_ok', { id: 'a_ok', role: 'assistant', parentMessageId: 'bad_t', text: '正常回复' })

  const api = createApi(store, { systemMessage: '系统' })
  const current = [{ id: 'u2', role: 'user', parentMessageId: 'a_ok', text: '继续' }]
  const { messages, numTokens, trimInfo } = await api._buildMessages(current, {}, {})

  assert.deepEqual(messages.map(m => m.content), ['系统', '有效最早消息', '正常回复', '继续'])
  assert.equal(trimInfo.keptHistoryMessages, 2)
  assert.equal(trimInfo.attemptedHistoryMessages, 2)
  assert.equal(trimInfo.trimmed, false)
  assert.equal(numTokens, sumExpectedTokens(messages))
})

test('_buildMessages 超预算或超条数上限被拒的批次不计入最终 numTokens，20% 预算余量边界准确', async () => {
  const store = new Map()
  // 每条 40 英文字符 -> 4 + 10 = 14 tokens
  store.set('h1', { id: 'h1', role: 'user', text: 'a'.repeat(40) })
  store.set('h2', { id: 'h2', role: 'assistant', parentMessageId: 'h1', text: 'b'.repeat(40) })
  store.set('h3', { id: 'h3', role: 'user', parentMessageId: 'h2', text: 'c'.repeat(40) })

  const current = [{ id: 'cur', role: 'user', parentMessageId: 'h3', text: 'd'.repeat(40) }]
  // 无 systemMessage：
  // cur = 14 tokens
  // cur + h3 = 28 tokens -> 28 * 1.2 = 33.6 <= 34 (接受)
  // cur + h3 + h2 = 42 tokens -> 42 * 1.2 = 50.4 > 34 (拒绝)
  const budgetApi = createApi(store, {
    systemMessage: '',
    maxModelTokens: 134,
    maxResponseTokens: 100 // promptBudget = 34
  })
  const budgetRes = await budgetApi._buildMessages(current, {}, {})

  assert.deepEqual(budgetRes.messages.map(m => m.content), ['c'.repeat(40), 'd'.repeat(40)])
  assert.equal(budgetRes.trimInfo.stopReason, 'budget')
  assert.equal(budgetRes.trimInfo.keptHistoryMessages, 1)
  assert.equal(budgetRes.trimInfo.attemptedHistoryMessages, 2)
  assert.equal(budgetRes.trimInfo.droppedHistoryMessages, 1)
  assert.equal(budgetRes.trimInfo.trimmed, true)
  assert.equal(budgetRes.numTokens, sumExpectedTokens(budgetRes.messages))

  // 条数上限：chatgptBlockCount = 2，接受 h3 和 h2，拒绝 h1
  const blockApi = createApi(store, {
    systemMessage: '',
    maxModelTokens: 10000,
    maxResponseTokens: 100,
    chatgptBlockCount: 2
  })
  const blockRes = await blockApi._buildMessages(current, {}, {})
  assert.deepEqual(blockRes.messages.map(m => m.content), ['b'.repeat(40), 'c'.repeat(40), 'd'.repeat(40)])
  assert.equal(blockRes.trimInfo.stopReason, 'block_count_reached')
  assert.equal(blockRes.trimInfo.keptHistoryMessages, 2)
  assert.equal(blockRes.trimInfo.attemptedHistoryMessages, 3)
  assert.equal(blockRes.trimInfo.droppedHistoryMessages, 1)
  assert.equal(blockRes.trimInfo.trimmed, true)
  assert.equal(blockRes.numTokens, sumExpectedTokens(blockRes.messages))
})

test('_buildMessages 处理 opts.turnContent 替换时不原地修改存储对象与调用方数组，且按替换后内容计入 token', async () => {
  const store = new Map()
  const storedParent = {
    id: 'u_turn',
    role: 'user',
    text: '看图',
    originalContent: [
      { type: 'text', text: '看图' },
      { type: 'text', text: '[图片]' }
    ]
  }
  store.set('u_turn', storedParent)

  const callerTurnParts = [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
  ]

  const api = createApi(store, { systemMessage: '' })
  const current = [{ id: 't_cur', role: 'user', parentMessageId: 'u_turn', text: '继续说明' }]
  const { messages, numTokens } = await api._buildMessages(current, {
    turnContent: { id: 'u_turn', content: callerTurnParts }
  }, {})

  assert.equal(messages.length, 2)
  assert.equal(messages[0].content[1].type, 'image_url')
  // 修改返回消息中的 part，确认不污染调用方与存储对象
  messages[0].content[0].text = '被外部修改'
  assert.equal(callerTurnParts[0].text, '看图')
  assert.equal(storedParent.originalContent[1].text, '[图片]')
  assert.equal(storedParent.originalContent[0].text, '看图')

  // image_url 按 1500 token 计，而非 [图片] 的几个字符
  const expectedWithoutMutation = expectedTokensForMessage({
    role: 'user',
    content: [
      { type: 'text', text: '看图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
    ]
  }) + expectedTokensForMessage({ role: 'user', content: '继续说明' })
  assert.equal(numTokens, expectedWithoutMutation)
})
