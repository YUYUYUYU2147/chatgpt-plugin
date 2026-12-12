import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createToolForwardMock } from './fixtures/toolForwardMock.mjs'

// 隔离宿主、媒体与工具模块，直测 Core + 4 家真实客户端 + 回复通道投影的真实出站请求体与历史落库。
mock.module('../../../lib/common/common.js', { defaultExport: { sleep: async () => {} } })
let mcpToolsFixture = []
mock.module('../utils/mcp.js', { defaultExport: { getTools: () => mcpToolsFixture, isInitialized: () => mcpToolsFixture.length > 0 } })
mock.module('../utils/toolForward.js', { namedExports: createToolForwardMock().namedExports })
mock.module('../utils/hostedTools.js', { namedExports: { getEnabledHostedBuiltinTools: () => [] } })
mock.module('../utils/innerOs.js', { namedExports: { syncInnerOs() {} } })

const coreSource = fs.readFileSync(new URL('../model/core.js', import.meta.url), 'utf8')
for (const [, name, modPath] of coreSource.matchAll(/import \{ (\w+) \} from '(\.\.\/utils\/(?:tools|anythingllm)\/[^']+)'/g)) {
  if (name === 'mergeTrustedToolArgs') continue
  mock.module(modPath, { namedExports: { [name]: class {
    name = name
    function() { return { name, description: name, parameters: { type: 'object', properties: {} } } }
    async func() { return 'ok' }
  } } })
}

let mockedQuotedMedias = []
let mockedQuotedFailed = 0
mock.module('../utils/quotedImage.js', { namedExports: {
  QUOTED_IMAGE_FAILURE_HINT: '（引用的图片获取失败，请勿臆测图片内容）',
  loadQuotedImages: async () => ({ medias: mockedQuotedMedias, failed: mockedQuotedFailed }),
  resolveTurnSystem: (_prepared, system) => system
} })

const FIXTURE_HISTORY_TS = 1764500000000
let fakeNowLabel = '2026-12-01 10:00:00'
mock.module('../utils/common.js', { namedExports: {
  extractContentFromFile() {},
  formatDate: d => (d && d.getTime() === FIXTURE_HISTORY_TS) ? `TS-${FIXTURE_HISTORY_TS}` : fakeNowLabel,
  parseSourceImg() {},
  getMasterQQ: async () => [],
  getUin: e => e?.self_id ?? '',
  getUserData: async () => ({}),
  normalizeChatMode: mode => mode
} })

let fetchHandler
mock.module('../utils/proxy.js', { namedExports: {
  getProxy() {},
  async newFetch(url, opts) { return fetchHandler(url, opts) }
} })

const Config = {
  defaultProviderId: 'gem-1',
  fallbackProviderId: '',
  modelProviders: {
    api: [
      { id: 'api-1', name: 'Chat主', apiKey: 'k-api', openAiBaseUrl: 'https://api.example.com/v1', model: 'gpt-4o', promptPrefixOverride: 'API设定', apiStream: false, apiMaxToken: 4096, maxModelTokens: 16384 }
    ],
    responses: [
      { id: 'resp-1', name: 'Resp主', responsesApiKey: 'k-resp', responsesApiBaseUrl: 'https://resp.example.com/v1', responsesModel: 'o3', responsesSystemPrompt: 'Resp设定', responsesStore: false, responsesApiMaxToken: 4096, responsesMaxModelTokens: 16384 }
    ],
    claude: [
      { id: 'claude-1', name: 'Claude主', claudeApiKey: 'k-claude', claudeApiBaseUrl: 'https://claude.example.com', claudeApiModel: 'claude-3-7-sonnet', claudeSystemPrompt: 'Claude设定', claudeApiMaxToken: 4096 }
    ],
    gemini: [
      { id: 'gem-1', name: 'Gem主', geminiKey: 'k-gem-1', geminiBaseUrl: 'https://gem.example.com', geminiModel: 'gemini-2.5-pro', geminiPrompt: 'Gem设定', geminiReplyChannelMode: 'off', geminiMaxOutputTokens: 4096 },
      { id: 'gem-2', name: 'Gem备', geminiKey: 'k-gem-2', geminiBaseUrl: 'https://gem.example.com', geminiModel: 'gemini-2.5-flash', geminiPrompt: 'Gem备设定', geminiReplyChannelMode: 'off', geminiMaxOutputTokens: 4096 }
    ]
  },
  providerInputControls: [
    { providerId: 'gem-1', bindBotIds: [], enableContextInjection: true, enableMcp: false },
    { providerId: 'gem-2', bindBotIds: [], enableContextInjection: true, enableMcp: false }
  ],
  getCurrentTime: true,
  smartMode: false,
  enableMcp: false,
  toolDefaultArr: [],
  toolGameQueryArr: [],
  toolGroupAdminArr: [],
  serpSourceArr: [],
  enableHooks: false,
  enableGroupContext: false,
  groupContextLength: 20,
  groupContextTip: '以下是群聊记录提示',
  enableForceToolKeywords: true,
  geminiForceToolKeywords: ['Current time'],
  mediaRecognitionSource: 'Orignal',
  llm_maxToolRounds: 3,
  chatgptBlockCount: 50,
  tts_First_person: '派蒙',
  debug: false
}
Config.getConfig = () => structuredClone(Object.fromEntries(Object.entries(Config).filter(([, v]) => typeof v !== 'function')))
Config.save = () => true
Config.commit = () => true
mock.module('../utils/config.js', { namedExports: { Config, providerDefaults: {} } })

globalThis.logger = { info() {}, warn() {}, error() {}, mark() {}, debug() {} }
globalThis.redis = { get: async () => null, set: async () => {}, del: async () => 1 }

const { projectReplyChannelContents } = await import('../utils/geminiReplyChannel.js')
const { CustomGoogleGeminiClient } = await import('../client/CustomGoogleGeminiClient.js')
const { ClaudeAPIClient } = await import('../client/ClaudeAPIClient.js')
const { ChatGPTAPI } = await import('../utils/openai/chatgpt-api.js')
const { ResponsesAPI } = await import('../utils/openai/responses-api.js')
const { default: Core } = await import('../model/core.js')

const jsonResp = data => ({ ok: true, status: 200, json: async () => data, text: async () => JSON.stringify(data) })

test('回复通道协议：空历史/首轮/多轮下静态基线不含时间，末尾同步节点独立承载 time_context 与 context_injection，跨轮与工具回调前缀稳定', () => {
  const sys = '你是星璃，保持温柔冷静。'
  const emptyProj = projectReplyChannelContents({
    contents: [],
    systemMessage: sys,
    style: 'neutral',
    contextInjection: '注入A',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.doesNotMatch(JSON.stringify(emptyProj.slice(0, 3)), /Current time/)
  assert.equal(emptyProj.at(-1).parts[0].functionResponse.response.content.time_context, 'Current time: 2026-12-01 10:00:00.')
  assert.equal(emptyProj.at(-1).parts[0].functionResponse.response.content.context_injection, '注入A')

  const turn1 = projectReplyChannelContents({
    contents: [{ role: 'user', parts: [{ text: '第一句' }] }],
    systemMessage: sys,
    style: 'neutral',
    contextInjection: '注入1',
    timeContext: 'Current time: 2026-12-01 10:01:00.'
  })
  const turn2 = projectReplyChannelContents({
    contents: [
      { role: 'user', parts: [{ text: '第一句' }] },
      { role: 'model', parts: [{ text: '第一答' }] },
      { role: 'user', parts: [{ text: '第二句' }] }
    ],
    systemMessage: sys,
    style: 'neutral',
    contextInjection: '注入2',
    timeContext: 'Current time: 2026-12-01 10:05:00.\nConversation timeline:\n- 2026-12-01 10:01:00'
  })
  // 静态基线（前 3 条 init_world）跨轮逐字节一致
  assert.equal(JSON.stringify(turn1.slice(0, 3)), JSON.stringify(turn2.slice(0, 3)))
  assert.doesNotMatch(JSON.stringify(turn2.slice(0, 3)), /Current time|Conversation timeline/)
  assert.equal(turn2.at(-1).parts[0].functionResponse.response.content.context_injection, '注入2')
  assert.match(turn2.at(-1).parts[0].functionResponse.response.content.time_context, /10:05:00/)

  // 工具回调轮：前缀与首轮同步节点保持逐字节一致
  const toolRound = projectReplyChannelContents({
    contents: [
      { role: 'user', parts: [{ text: '查天气' }] },
      { role: 'model', parts: [{ functionCall: { name: 'weather', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'weather', response: { content: '晴' } } }] }
    ],
    systemMessage: sys,
    style: 'neutral',
    contextInjection: '注入1',
    timeContext: 'Current time: 2026-12-01 10:01:00.'
  })
  const beforeTool = projectReplyChannelContents({
    contents: [{ role: 'user', parts: [{ text: '查天气' }] }],
    systemMessage: sys,
    style: 'neutral',
    contextInjection: '注入1',
    timeContext: 'Current time: 2026-12-01 10:01:00.'
  })
  assert.equal(JSON.stringify(toolRound.slice(0, beforeTool.length)), JSON.stringify(beforeTool))
})

test('普通 Gemini：时间块下沉至最后一条普通用户消息（兼容多模态与工具回调第 2 轮不重复拼接且不污染历史）', async () => {
  const store = new Map()
  const bodies = []
  let callIndex = 0
  const client = new CustomGoogleGeminiClient({
    key: 'k-gem',
    baseUrl: 'https://gem.example.com',
    model: 'gemini-2.5-pro',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      callIndex++
      if (callIndex === 1) {
        return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] } }] })
      }
      return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '完成' }] } }] })
    }
  })
  client.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])
  await client.sendMessage('看图并ping', {
    system: '纯净系统提示',
    medias: [{ mimeType: 'image/png', data: 'AAAA' }],
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(bodies.length, 2)
  // 第 1 轮与第 2 轮：system_instruction 真实存在且不含时间，用户轮含一次时间且保留图片，第 2 轮 functionResponse 不含时间
  for (const body of bodies) {
    const sysText = body.system_instruction?.parts?.map(p => p.text).join('') || ''
    assert.match(sysText, /纯净系统提示/)
    assert.doesNotMatch(sysText, /Current time|Conversation timeline/)
    const userTurn = body.contents[0]
    assert.equal(userTurn.parts[0].text.match(/Current time: 2026-12-01 10:00:00\./g)?.length, 1)
    assert.equal(userTurn.parts[1].inline_data.mime_type, 'image/png')
  }
  assert.doesNotMatch(JSON.stringify(bodies[1].contents.at(-1)), /Current time/)
  // 持久化历史不含时间块
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /Current time/)
  }
})

test('Claude：时间块下沉至最后一条普通用户消息（多模态与工具回调第 2 轮不误插 tool_result 且不污染历史）', async () => {
  const store = new Map()
  const bodies = []
  let callIndex = 0
  const client = new ClaudeAPIClient({
    key: 'k-claude',
    baseUrl: 'https://claude.example.com',
    model: 'claude-3-7-sonnet',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      callIndex++
      if (callIndex === 1) {
        return jsonResp({ id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'ping', input: {} }] })
      }
      return jsonResp({ id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好了' }] })
    }
  })
  client.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])
  await client.sendMessage('看图并查一下', {
    system: '纯净Claude系统',
    medias: [{ mimeType: 'image/png', data: 'BBBB' }],
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    assert.doesNotMatch(String(body.system || ''), /Current time/)
    const userContent = body.messages[0].content
    const textBlocks = userContent.filter(b => b.type === 'text')
    assert.equal(textBlocks[0].text.match(/Current time: 2026-12-01 10:00:00\./g)?.length, 1)
    assert.equal(userContent.some(b => b.type === 'image'), true)
  }
  assert.doesNotMatch(JSON.stringify(bodies[1].messages.at(-1)), /Current time/)
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /Current time/)
  }
})

test('Chat API：时间块下沉至最后一条 user 消息（多模态与工具回调不重复拼接且不污染历史）', async () => {
  const store = new Map()
  const bodies = []
  const client = new ChatGPTAPI({
    apiKey: 'k-api',
    apiBaseUrl: 'https://api.example.com/v1',
    completionParams: { model: 'gpt-4o' },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return jsonResp({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: '收到' } }] })
    }
  })
  const multiContent = [
    { type: 'text', text: '描述图片' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,CCCC' } }
  ]
  const first = await client.sendMessage(multiContent, {
    systemMessage: '纯净OpenAI系统',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  // 模拟工具回调第 2 轮（与 model/core.js 同口径：content 传 null，通过 appendMessages 追加 assistant + role: 'tool'）
  await client.sendMessage(null, {
    systemMessage: '纯净OpenAI系统',
    timeContext: 'Current time: 2026-12-01 10:00:00.',
    appendMessages: [
      { id: 'a1', role: 'assistant', text: '', parentMessageId: first.parentMessageId, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
      { id: 't1', role: 'tool', text: 'pong', parentMessageId: 'a1', toolCallId: 'c1' }
    ]
  })
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    assert.doesNotMatch(body.messages[0].content, /Current time/)
    const userMsg = body.messages.find(m => m.role === 'user')
    const textPart = Array.isArray(userMsg.content)
      ? userMsg.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
      : userMsg.content
    assert.equal(textPart.match(/Current time: 2026-12-01 10:00:00\./g)?.length, 1)
  }
  assert.equal(bodies[1].messages.at(-1).role, 'tool')
  assert.doesNotMatch(bodies[1].messages.at(-1).content, /Current time/)
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /Current time/)
  }
})

test('Responses API：时间块下沉至最后一条普通 user 消息，不原地修改共享数组，store=true 纯工具返回轮安全跳过', async () => {
  const bodies = []
  const client = new ResponsesAPI({
    apiKey: 'k-resp',
    apiBaseUrl: 'https://resp.example.com/v1',
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      return jsonResp({ id: 'resp-1', output_text: '完成', output: [] })
    }
  })
  // 1. stateless 多模态 + 工具回调第 2 轮共享数组不被原地污染
  const sharedInput = [
    { role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: 'data:image/png;base64,DDDD' }] }
  ]
  const snapshotBefore = JSON.stringify(sharedInput)
  await client.sendMessage(sharedInput, { instructions: '纯净Resp系统', timeContext: 'Current time: 2026-12-01 10:00:00.' })
  assert.equal(JSON.stringify(sharedInput), snapshotBefore, '不得原地修改输入数组')

  sharedInput.push({ type: 'function_call_output', call_id: 'call_1', output: 'pong' })
  await client.sendMessage(sharedInput, { instructions: '纯净Resp系统', timeContext: 'Current time: 2026-12-01 10:00:00.' })
  assert.doesNotMatch(bodies[1].instructions, /Current time/)
  assert.equal(bodies[1].input[0].content[0].text.match(/Current time: 2026-12-01 10:00:00\./g)?.length, 1)
  assert.doesNotMatch(JSON.stringify(bodies[1].input[1]), /Current time/)

  // 2. store=true 的纯工具返回轮（无普通 user 消息）：安全跳过不报错
  const storeToolOnly = [{ type: 'function_call_output', call_id: 'call_2', output: 'ok' }]
  await client.sendMessage(storeToolOnly, { store: true, previousResponseId: 'resp-1', instructions: '纯净Resp系统', timeContext: 'Current time: 2026-12-01 10:00:00.' })
  assert.deepEqual(bodies[2].input, storeToolOnly)
})

test('Core 集成：getCurrentTime 开关、关键词强制工具不误触、空 prompt 引用图兜底与主备重试不重复拼接', async () => {
  const e = { self_id: '10001', user_id: 'u1', isGroup: false, isMaster: true, msg: '你好', sender: { user_id: 'u1', nickname: '测试' }, reply: async () => {} }

  // 1. 关闭 getCurrentTime 时不注入时间块
  Config.getCurrentTime = false
  let lastBody = null
  fetchHandler = async (_url, init) => {
    lastBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '无时间' }] } }] })
  }
  await Core.sendMessage('你好', { replyTimestamps: [1764500000000] }, 'gem-1', e)
  assert.doesNotMatch(JSON.stringify(lastBody), /Current time|Conversation timeline/)

  // 2. 开启 getCurrentTime + 智能模式挂工具 + 关键词为 "Current time"：
  // 普通消息不因时间块误触发 toolMode=ANY（保持 AUTO）；仅当原始 prompt 含关键词时才触发 ANY；且主备重试不重复拼接
  Config.getCurrentTime = true
  Config.smartMode = true
  Config.enableMcp = true
  Config.providerInputControls = [
    { providerId: 'gem-1', bindBotIds: [], enableContextInjection: true, enableMcp: true },
    { providerId: 'gem-2', bindBotIds: [], enableContextInjection: true, enableMcp: true }
  ]
  mcpToolsFixture = [{ name: 'ping', isMcpTool: true, function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }]
  Config.fallbackProviderId = 'gem-2'
  const fallbackBodies = []
  let attempt = 0
  fetchHandler = async (_url, init) => {
    const parsed = JSON.parse(init.body)
    fallbackBodies.push(parsed)
    attempt++
    if (attempt <= 2) throw new Error('网络超时')
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '备用成功' }] } }] })
  }
  const fbRes = await Core.sendMessage('普通消息', { replyTimestamps: [1764500000000] }, 'gem-1', e, { allowFallback: true, enableSmart: true })
  assert.equal(fbRes.text, '备用成功')
  assert.equal(fallbackBodies.length, 3)
  for (const b of fallbackBodies) {
    const sysText = b.system_instruction?.parts?.map(p => p.text).join('') || ''
    assert.match(sysText, /Gem设定/)
    assert.doesNotMatch(sysText, /Current time|Conversation timeline/)
    assert.equal(b.toolConfig?.functionCallingConfig?.mode, 'AUTO', '时间块含 Current time 不应误触强制工具模式')
    assert.equal(b.contents[0].parts[0].text.match(/Current time:/g)?.length, 1)
    assert.equal(b.contents[0].parts[0].text.match(/Conversation timeline:/g)?.length, 1)
  }

  // 对照：原始 prompt 本身含关键词时正常触发 ANY
  Config.fallbackProviderId = ''
  let keywordBody = null
  fetchHandler = async (_url, init) => {
    keywordBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '触发成功' }] } }] })
  }
  await Core.sendMessage('请告诉我 Current time', {}, 'gem-1', e, { enableSmart: true })
  assert.equal(keywordBody.toolConfig?.functionCallingConfig?.mode, 'ANY')
  Config.smartMode = false
  Config.enableMcp = false
  mcpToolsFixture = []

  // 3. 引用图时 prompt 为空：不因时间块破坏「请描述这张图片」兜底文案（Responses 路径）
  Config.fallbackProviderId = ''
  mockedQuotedMedias = [{ mimeType: 'image/png', data: 'EEEE' }]
  let respBody = null
  fetchHandler = async (_url, init) => {
    respBody = JSON.parse(init.body)
    return jsonResp({ id: 'r-img', output_text: '这是一张图', output: [] })
  }
  await Core.sendMessage('', {}, 'resp-1', e)
  mockedQuotedMedias = []
  assert.doesNotMatch(respBody.instructions, /Current time/)
  const textItem = respBody.input[0].content.find(c => c.type === 'input_text')
  assert.match(textItem.text, /请描述这张图片/)
  assert.match(textItem.text, /Current time:/)

  // 4. Gemini 回复通道旁路（search=true）与主备混用（主开回复通道 neutral → 备关回复通道 off）
  Config.getCurrentTime = true
  Config.modelProviders.gemini[0].geminiReplyChannelMode = 'neutral'
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = true
  let bypassBody = null
  fetchHandler = async (_url, init) => {
    bypassBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '旁路成功' }] } }] })
  }
  await Core.sendMessage('搜一下', {}, 'gem-1', e)
  assert.doesNotMatch(bypassBody.system_instruction?.parts?.map(p => p.text).join('') || '', /Current time/)
  assert.equal(bypassBody.contents[0].parts[0].text.match(/Current time:/g)?.length, 1)

  // 主(neutral) 失败回退 备(off)：主放末尾同步节点 time_context，备放普通用户轮尾部，均无重复且 system 不含时间
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = false
  Config.modelProviders.gemini[1].geminiReplyChannelMode = 'off'
  Config.fallbackProviderId = 'gem-2'
  const mixedBodies = []
  let mixedAttempt = 0
  fetchHandler = async (_url, init) => {
    mixedBodies.push(JSON.parse(init.body))
    mixedAttempt++
    if (mixedAttempt <= 2) throw new Error('主条目临时失败')
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '混用备用成功' }] } }] })
  }
  const mixedRes = await Core.sendMessage('混用回退', {}, 'gem-1', e, { allowFallback: true })
  assert.equal(mixedRes.text, '混用备用成功')
  assert.equal(mixedBodies.length, 3)
  assert.match(mixedBodies[0].contents.at(-1).parts[0].functionResponse.response.content.time_context, /Current time:/)
  assert.doesNotMatch(JSON.stringify(mixedBodies[0].contents.slice(0, 3)), /Current time/)
  assert.doesNotMatch(mixedBodies[2].system_instruction?.parts?.map(p => p.text).join('') || '', /Current time/)
  assert.equal(mixedBodies[2].contents[0].parts[0].text.match(/Current time:/g)?.length, 1)
  Config.modelProviders.gemini[0].geminiReplyChannelMode = 'off'
  Config.fallbackProviderId = ''
})

test('票01 - 普通 Gemini 工具回调轮 system_instruction 字节级不变且五段尾部动态上下文按固定顺序落位、兼容空文本带图与多轮回调不重复', async () => {
  const store = new Map()
  const bodies = []
  let callIndex = 0
  const client = new CustomGoogleGeminiClient({
    key: 'k-gem',
    baseUrl: 'https://gem.example.com',
    model: 'gemini-2.5-pro',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      callIndex++
      if (callIndex === 1) {
        return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] } }] })
      }
      if (callIndex === 2) {
        return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] } }] })
      }
      return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '最终回复' }] } }] })
    }
  })
  client.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])

  const inputMedias = [{ mimeType: 'image/png', data: 'IMGDATA' }]
  await client.sendMessage('', {
    system: '纯净静态基线',
    medias: inputMedias,
    groupContext: '【1-群聊记录】群友A：刚发了一张图',
    contextInjection: '【2-上下文注入】记忆片段',
    autoReplyPrompt: '【3-自主回复】插话说明',
    quotedImageFailureHint: '【4-引用图失败】获取失败',
    timeContext: '【5-时间】Current time: 2026-12-01 10:00:00.'
  })

  assert.equal(bodies.length, 3)
  // 首轮与后续两轮工具回调 system_instruction 字节级完全一致，且不含「以下是工具调用的结果」与任何动态段
  const expectedSys = JSON.stringify(bodies[0].system_instruction)
  assert.equal(bodies[0].system_instruction.parts[0].text, '纯净静态基线')
  assert.equal(JSON.stringify(bodies[1].system_instruction), expectedSys)
  assert.equal(JSON.stringify(bodies[2].system_instruction), expectedSys)
  assert.doesNotMatch(expectedSys, /以下是工具调用的结果|1-群聊记录|2-上下文注入|3-自主回复|4-引用图失败|5-时间/)

  const expectedTail = [
    '【1-群聊记录】群友A：刚发了一张图',
    '【2-上下文注入】记忆片段',
    '【3-自主回复】插话说明',
    '【4-引用图失败】获取失败',
    '【5-时间】Current time: 2026-12-01 10:00:00.'
  ].join('\n\n')

  for (const body of bodies) {
    const userTurn = body.contents[0]
    assert.ok(userTurn.parts.some(p => p.inline_data?.mime_type === 'image/png' && p.inline_data?.data === 'IMGDATA'), '空文本带图须保留 inline_data')
    const textParts = userTurn.parts.filter(p => typeof p.text === 'string').map(p => p.text)
    assert.equal(textParts.join('\n'), expectedTail, '五段尾部动态上下文须按严格顺序以双换行拼接且不重复叠加')
  }
  // 工具返回轮不包含尾部动态上下文
  assert.doesNotMatch(JSON.stringify(bodies[1].contents.at(-1)), /1-群聊记录|2-上下文注入|3-自主回复|4-引用图失败|5-时间/)
  // Redis 历史不落库任何尾部动态上下文
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /1-群聊记录|2-上下文注入|3-自主回复|4-引用图失败|5-时间/)
  }
})

test('票01 - 回复通道协议：末尾同步节点保留 context_injection 与 time_context，新增 tail_context 承载群聊/自主回复/引用图失败且不污染静态基线', () => {
  const projected = projectReplyChannelContents({
    contents: [{ role: 'user', parts: [{ text: '你好' }] }],
    systemMessage: '静态人设基线',
    style: 'neutral',
    tailContext: '【群聊】测试\n\n【自主回复】测试\n\n（引用的图片获取失败，请勿臆测图片内容）',
    contextInjection: '【注入】记忆',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.doesNotMatch(JSON.stringify(projected.slice(0, 3)), /【群聊】|【自主回复】|引用的图片获取失败|【注入】|Current time/)
  const syncContent = projected.at(-1).parts[0].functionResponse.response.content
  assert.equal(syncContent.tail_context, '【群聊】测试\n\n【自主回复】测试\n\n（引用的图片获取失败，请勿臆测图片内容）')
  assert.equal(syncContent.context_injection, '【注入】记忆')
  assert.equal(syncContent.time_context, 'Current time: 2026-12-01 10:00:00.')

  // tailContext 为空时不添加 tail_context 字段，保持向后兼容
  const withoutTail = projectReplyChannelContents({
    contents: [{ role: 'user', parts: [{ text: '你好' }] }],
    systemMessage: '静态人设基线',
    style: 'neutral',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(Object.hasOwn(withoutTail.at(-1).parts[0].functionResponse.response.content, 'tail_context'), false)
})

test('票01 - Core Gemini 双轨（协议生效/旁路/主备开↔关混用）：静态基线保留 [name] 替换、五段全下沉、群历史单轮防重拉且不丢段', async t => {
  const prevEnableHooks = Config.enableHooks
  const prevHookServers = Config.hookServers
  const prevEnableGroupContext = Config.enableGroupContext
  const prevGroupContextLength = Config.groupContextLength
  const prevFallback = Config.fallbackProviderId
  const prevGem0 = structuredClone(Config.modelProviders.gemini[0])
  const prevGem1 = structuredClone(Config.modelProviders.gemini[1])
  const prevFetch = globalThis.fetch

  const hookUrl = 'http://hook.local/ticket01'
  let hookFetchCount = 0
  globalThis.fetch = async url => {
    if (String(url) === hookUrl) {
      hookFetchCount++
      return new Response('【钩子注入】实时记忆', { status: 200 })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  t.after(() => {
    Config.enableHooks = prevEnableHooks
    Config.hookServers = prevHookServers
    Config.enableGroupContext = prevEnableGroupContext
    Config.groupContextLength = prevGroupContextLength
    Config.fallbackProviderId = prevFallback
    Config.modelProviders.gemini[0] = prevGem0
    Config.modelProviders.gemini[1] = prevGem1
    globalThis.fetch = prevFetch
    mockedQuotedFailed = 0
  })

  Config.enableHooks = true
  Config.hookServers = JSON.stringify([{ enabled: true, url: hookUrl, when: 'turn' }])
  Config.enableGroupContext = true
  Config.groupContextLength = 2
  Config.getCurrentTime = true
  Config.modelProviders.gemini[0].geminiPrompt = '你是[name]，静态设定。'
  Config.modelProviders.gemini[0].geminiReplyChannelMode = 'neutral'
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = false
  Config.modelProviders.gemini[1].geminiPrompt = '备用设定'
  Config.modelProviders.gemini[1].geminiReplyChannelMode = 'off'
  Config.modelProviders.gemini[1].geminiEnableGoogleSearch = false
  Config.fallbackProviderId = 'gem-2'
  mockedQuotedFailed = 1

  let historyFetchCount = 0
  const groupEvent = {
    self_id: '10001',
    user_id: 'u1',
    group_id: '88888',
    isGroup: true,
    isMaster: false,
    msg: '刚发的图是什么',
    message_id: 'm1',
    seq: 10,
    time: 1764500000,
    raw_message: '刚发的图是什么',
    sender: { user_id: 'u1', card: '群友甲', nickname: '群友甲', role: 'member' },
    group: {
      group_id: '88888',
      name: '缓存测试群',
      pickMember: () => ({ card: '星璃Bot', nickname: '星璃' }),
      async getChatHistory() {
        historyFetchCount++
        return [
          { message_id: 'h1', time: 1764500000, sender: { user_id: 'u2', card: '群友乙', role: 'member' }, raw_message: '最新群消息内容' },
          { message_id: 'h2', time: 1764500001, sender: { user_id: 'u3', nickname: '群友丙', role: 'member' } }
        ]
      }
    },
    reply: async () => {}
  }

  const bodies = []
  let attempt = 0
  fetchHandler = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    attempt++
    if (attempt <= 2) throw new Error('主线路失败')
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '备用回复' }] } }] })
  }

  await Core.sendMessage('刚发的图是什么', {}, 'gem-1', groupEvent, {
    allowFallback: true,
    groupAutoReply: true,
    settings: { enableGroupContext: true, groupContextFromLatest: true }
  })

  assert.equal(bodies.length, 3)
  assert.equal(historyFetchCount, 1, '单轮主备切换只应拉取一次群聊记录')
  assert.equal(hookFetchCount, 1, '单轮主备切换只应拉取一次上下文注入')

  // 主（回复通道协议）：静态基线含 [name]->星璃Bot，不含任何动态段；同步节点含 tail_context / context_injection / time_context
  const primaryStatic = bodies[0].contents[2].parts[0].functionResponse.response.content.system_prompt
  assert.equal(primaryStatic, '你是星璃Bot，静态设定。')
  const primarySync = bodies[0].contents.at(-1).parts[0].functionResponse.response.content
  assert.match(primarySync.tail_context, /最新群消息内容/)
  assert.match(primarySync.tail_context, /【群聊自主回复】/)
  assert.match(primarySync.tail_context, /引用的图片获取失败/)
  assert.equal(primarySync.context_injection, '【钩子注入】实时记忆')
  assert.match(primarySync.time_context, /Current time:/)

  // 备（普通 Gemini）：system_instruction 仅含静态基线；末尾 user 消息按顺序包含全部 5 段
  const backupSys = bodies[2].system_instruction.parts[0].text
  assert.equal(backupSys, '你是星璃Bot，静态设定。')
  const backupUserText = bodies[2].contents[0].parts[0].text
  const idxGroup = backupUserText.indexOf('最新群消息内容')
  const idxHook = backupUserText.indexOf('【钩子注入】实时记忆')
  const idxAuto = backupUserText.indexOf('【群聊自主回复】')
  const idxQuoted = backupUserText.indexOf('引用的图片获取失败')
  const idxTime = backupUserText.indexOf('Current time:')
  assert.ok(idxGroup > 0 && idxHook > idxGroup && idxAuto > idxHook && idxQuoted > idxAuto && idxTime > idxQuoted, '普通 Gemini 五段顺序必须严格为 群聊→注入→自主回复→引用图失败→时间')

  // 协议旁路（search=true）验证：主条目虽开启 neutral，但旁路后由客户端自动将 5 段全部落位到普通用户消息尾部不丢段
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = true
  Config.fallbackProviderId = ''
  let bypassBody = null
  fetchHandler = async (_url, init) => {
    bypassBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '旁路回复' }] } }] })
  }
  await Core.sendMessage('搜一下', {}, 'gem-1', groupEvent, {
    groupAutoReply: true,
    settings: { enableGroupContext: true, groupContextFromLatest: true }
  })
  assert.equal(bypassBody.system_instruction.parts[0].text, '你是星璃Bot，静态设定。')
  const bypassText = bypassBody.contents[0].parts[0].text
  assert.match(bypassText, /最新群消息内容/)
  assert.match(bypassText, /【钩子注入】实时记忆/)
  assert.match(bypassText, /【群聊自主回复】/)
  assert.match(bypassText, /引用的图片获取失败/)
  assert.match(bypassText, /Current time:/)
})

test('票04 - Gemini 普通/回复通道/旁路：本轮召回记忆按精确顺序落入尾部动态上下文，不污染静态基线与历史，工具回调与关键词判定均稳健', async t => {
  const prevEnableHooks = Config.enableHooks
  const prevHookServers = Config.hookServers
  const prevEnableGroupContext = Config.enableGroupContext
  const prevGroupContextLength = Config.groupContextLength
  const prevSmartMode = Config.smartMode
  const prevEnableMcp = Config.enableMcp
  const prevControls = structuredClone(Config.providerInputControls)
  const prevGem0 = structuredClone(Config.modelProviders.gemini[0])
  const prevFetch = globalThis.fetch
  const hookUrl = 'http://hook.local/ticket04-gemini'

  globalThis.fetch = async url => {
    if (String(url) === hookUrl) {
      return new Response('【3-上下文注入】实时钩子', { status: 200 })
    }
    throw new Error(`unexpected fetch: ${url}`)
  }

  t.after(() => {
    Config.enableHooks = prevEnableHooks
    Config.hookServers = prevHookServers
    Config.enableGroupContext = prevEnableGroupContext
    Config.groupContextLength = prevGroupContextLength
    Config.smartMode = prevSmartMode
    Config.enableMcp = prevEnableMcp
    Config.providerInputControls = prevControls
    Config.modelProviders.gemini[0] = prevGem0
    globalThis.fetch = prevFetch
    mcpToolsFixture = []
    mockedQuotedFailed = 0
  })

  // 1. 客户端直测：普通 Gemini 6 段顺序 + 工具回调轮不清空不重复 + Redis 零污染
  const plainStore = new Map()
  const plainBodies = []
  let plainCall = 0
  const plainClient = new CustomGoogleGeminiClient({
    key: 'k-gem',
    baseUrl: 'https://gem.example.com',
    model: 'gemini-2.5-pro',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => plainStore.get(id),
    upsertMessage: async m => { plainStore.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      plainBodies.push(JSON.parse(init.body))
      plainCall++
      if (plainCall === 1) {
        return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] } }] })
      }
      return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '普通完成' }] } }] })
    }
  })
  plainClient.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])

  await plainClient.sendMessage('帮我查一下', {
    system: '纯净静态基线',
    groupContext: '【1-群聊记录】群友A：你好',
    memoryBlock: '【2-召回记忆】用户喜欢手冲咖啡',
    contextInjection: '【3-上下文注入】实时钩子',
    autoReplyPrompt: '【4-自主回复】插话说明',
    quotedImageFailureHint: '【5-引用图失败】获取失败',
    timeContext: '【6-时间】Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(plainBodies.length, 2)
  assert.equal(JSON.stringify(plainBodies[0].system_instruction), JSON.stringify(plainBodies[1].system_instruction))
  assert.doesNotMatch(JSON.stringify(plainBodies[0].system_instruction), /召回记忆/)
  const expectedSix = [
    '帮我查一下',
    '【1-群聊记录】群友A：你好',
    '【2-召回记忆】用户喜欢手冲咖啡',
    '【3-上下文注入】实时钩子',
    '【4-自主回复】插话说明',
    '【5-引用图失败】获取失败',
    '【6-时间】Current time: 2026-12-01 10:00:00.'
  ].join('\n\n')
  for (const body of plainBodies) {
    assert.equal(body.contents[0].parts[0].text, expectedSix)
  }
  assert.doesNotMatch(JSON.stringify(plainBodies[1].contents.at(-1)), /召回记忆/)
  for (const saved of plainStore.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /召回记忆/)
  }

  // 2. 客户端直测：回复通道协议 tail_context 4 段顺序 + 独立 context_injection/time_context + 工具回调轮静态基线与同步前缀字节不变
  const rcStore = new Map()
  const rcBodies = []
  let rcCall = 0
  const rcClient = new CustomGoogleGeminiClient({
    key: 'k-gem',
    baseUrl: 'https://gem.example.com',
    model: 'gemini-2.5-pro',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => rcStore.get(id),
    upsertMessage: async m => { rcStore.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      rcBodies.push(JSON.parse(init.body))
      rcCall++
      if (rcCall === 1) {
        return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'ping', args: {} } }] } }] })
      }
      return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'soliumbra_reply', args: { think_nya: '思考', game_content: '回复通道完成' } } }] } }] })
    }
  })
  rcClient.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])

  const rcRes = await rcClient.sendMessage('查一下咖啡', {
    system: '纯净静态基线',
    geminiReplyChannel: true,
    geminiReplyChannelStyle: 'neutral',
    groupContext: '【1-群聊记录】群友A：你好',
    memoryBlock: '【2-召回记忆】用户喜欢手冲咖啡',
    contextInjection: '【3-上下文注入】实时钩子',
    autoReplyPrompt: '【4-自主回复】插话说明',
    quotedImageFailureHint: '【5-引用图失败】获取失败',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(rcRes.text, '回复通道完成')
  assert.equal(rcBodies.length, 2)
  // 静态基线（前 3 条 init_world）不含召回记忆，且跨工具回调轮逐字节一致
  assert.doesNotMatch(JSON.stringify(rcBodies[0].contents.slice(0, 3)), /召回记忆/)
  assert.equal(JSON.stringify(rcBodies[0].contents.slice(0, 3)), JSON.stringify(rcBodies[1].contents.slice(0, 3)))
  // 工具回调轮保留同一份前缀（含 sync 节点中的 tail_context）逐字节一致
  assert.equal(JSON.stringify(rcBodies[1].contents.slice(0, rcBodies[0].contents.length)), JSON.stringify(rcBodies[0].contents))
  const rcSync = rcBodies[0].contents.at(-1).parts[0].functionResponse.response.content
  assert.equal(rcSync.tail_context, [
    '【1-群聊记录】群友A：你好',
    '【2-召回记忆】用户喜欢手冲咖啡',
    '【4-自主回复】插话说明',
    '【5-引用图失败】获取失败'
  ].join('\n\n'))
  assert.equal(rcSync.context_injection, '【3-上下文注入】实时钩子')
  assert.equal(rcSync.time_context, 'Current time: 2026-12-01 10:00:00.')
  for (const saved of rcStore.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /召回记忆/)
  }

  // 3. Core 集成：Gemini 关键词守卫（memoryBlock 含 "Current time" 不触发 ANY）+ 旁路模式（search=true）6 段完整顺序
  Config.enableHooks = true
  Config.hookServers = JSON.stringify([{ enabled: true, url: hookUrl, when: 'turn' }])
  Config.enableGroupContext = true
  Config.groupContextLength = 2
  Config.getCurrentTime = true
  Config.smartMode = true
  Config.enableMcp = true
  Config.providerInputControls = [{ providerId: 'gem-1', bindBotIds: [], enableContextInjection: true, enableMcp: true }]
  mcpToolsFixture = [{ name: 'ping', isMcpTool: true, function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }]
  Config.modelProviders.gemini[0].geminiPrompt = '纯净静态基线'
  Config.modelProviders.gemini[0].geminiReplyChannelMode = 'off'
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = false
  mockedQuotedFailed = 1

  const groupEvent = {
    self_id: '10001', user_id: 'u1', group_id: '88888', isGroup: true, isMaster: false,
    msg: '普通消息', message_id: 'm1', seq: 10, time: 1764500000, raw_message: '普通消息',
    sender: { user_id: 'u1', card: '群友甲', nickname: '群友甲', role: 'member' },
    bot: { pickMember: async () => ({ role: 'member' }) },
    group: {
      group_id: '88888', name: '测试群', pickMember: () => ({ card: '星璃', nickname: '星璃', info: { role: 'member' } }),
      getChatHistory: async () => [{ message_id: 'h1', time: 1764500000, sender: { user_id: 'u2', card: '群友乙', role: 'member' }, raw_message: '最新群消息' }]
    },
    reply: async () => {}
  }

  let normalBody = null
  fetchHandler = async (_url, init) => {
    normalBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }] })
  }
  await Core.sendMessage('普通消息', {}, 'gem-1', groupEvent, {
    enableSmart: true,
    memoryBlock: '  【召回记忆】包含关键词 Current time  ',
    groupAutoReply: true,
    settings: { enableGroupContext: true, groupContextFromLatest: true }
  })
  assert.equal(normalBody.toolConfig?.functionCallingConfig?.mode, 'AUTO', 'memoryBlock 命中关键词不得触发强制工具模式')
  const normalText = normalBody.contents[0].parts[0].text
  const nGroup = normalText.indexOf('最新群消息')
  const nMem = normalText.indexOf('【召回记忆】包含关键词 Current time')
  const nHook = normalText.indexOf('【3-上下文注入】实时钩子')
  const nAuto = normalText.indexOf('【群聊自主回复】')
  const nQuoted = normalText.indexOf('引用的图片获取失败')
  const nTime = normalText.lastIndexOf('Current time:')
  assert.ok(nGroup > 0 && nMem > nGroup && nHook > nMem && nAuto > nHook && nQuoted > nAuto && nTime > nQuoted)

  // 旁路模式（开启 neutral 但同时开启 search=true）同样走 6 段精确顺序
  Config.modelProviders.gemini[0].geminiReplyChannelMode = 'neutral'
  Config.modelProviders.gemini[0].geminiEnableGoogleSearch = true
  let bypassBody = null
  fetchHandler = async (_url, init) => {
    bypassBody = JSON.parse(init.body)
    return jsonResp({ candidates: [{ content: { role: 'model', parts: [{ text: '旁路ok' }] } }] })
  }
  await Core.sendMessage('普通消息', {}, 'gem-1', groupEvent, {
    memoryBlock: '【召回记忆】旁路验证',
    groupAutoReply: true,
    settings: { enableGroupContext: true, groupContextFromLatest: true }
  })
  assert.equal(bypassBody.system_instruction.parts[0].text, '纯净静态基线')
  const bText = bypassBody.contents[0].parts[0].text
  const bGroup = bText.indexOf('最新群消息')
  const bMem = bText.indexOf('【召回记忆】旁路验证')
  const bHook = bText.indexOf('【3-上下文注入】实时钩子')
  const bAuto = bText.indexOf('【群聊自主回复】')
  const bQuoted = bText.indexOf('引用的图片获取失败')
  const bTime = bText.indexOf('Current time:')
  assert.ok(bGroup > 0 && bMem > bGroup && bHook > bMem && bAuto > bHook && bQuoted > bAuto && bTime > bQuoted)
})

test('票04 - OpenAI Chat：经 option.memoryBlock 非破坏性前置拼接，双分支/多模态/纯图无文本块/工具回调/主备重试均不污染落库也不重复', async t => {
  const prevApi = structuredClone(Config.modelProviders.api)
  const prevDefault = Config.defaultProviderId
  const prevFallback = Config.fallbackProviderId
  const prevSmart = Config.smartMode
  const prevMcp = Config.enableMcp
  const prevControls = structuredClone(Config.providerInputControls)
  const prevGetTime = Config.getCurrentTime

  t.after(() => {
    Config.modelProviders.api = prevApi
    Config.defaultProviderId = prevDefault
    Config.fallbackProviderId = prevFallback
    Config.smartMode = prevSmart
    Config.enableMcp = prevMcp
    Config.providerInputControls = prevControls
    Config.getCurrentTime = prevGetTime
    mcpToolsFixture = []
    mockedQuotedMedias = []
  })

  // 1. 客户端直测：字符串、多模态文本块、无文本块纯图数组、工具回调第 2 轮、_upsertMessage 零污染
  const store = new Map()
  const clientBodies = []
  const client = new ChatGPTAPI({
    apiKey: 'k-api',
    apiBaseUrl: 'https://api.example.com/v1',
    completionParams: { model: 'gpt-4o' },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      clientBodies.push(JSON.parse(init.body))
      return jsonResp({ id: `cmpl-${clientBodies.length}`, choices: [{ message: { role: 'assistant', content: '收到' } }] })
    }
  })

  // 1a. 无文本块的纯图数组：前置 { type: 'text', text: memoryBlock }
  await client.sendMessage([{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }], {
    systemMessage: '系统设定',
    memoryBlock: '【记忆A】用户养猫'
  })
  assert.equal(clientBodies[0].messages.at(-1).content[0].type, 'text')
  assert.equal(clientBodies[0].messages.at(-1).content[0].text, '【记忆A】用户养猫')
  assert.equal(clientBodies[0].messages.at(-1).content[1].type, 'image_url')

  // 1b. 多模态文本块 + 工具回调第 2 轮 + timeContext
  store.clear()
  clientBodies.length = 0
  const first = await client.sendMessage([
    { type: 'text', text: '帮我看图' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }
  ], {
    systemMessage: '系统设定',
    memoryBlock: '【记忆B】喜欢手冲',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  await client.sendMessage(null, {
    systemMessage: '系统设定',
    memoryBlock: '【记忆B】喜欢手冲',
    timeContext: 'Current time: 2026-12-01 10:00:00.',
    appendMessages: [
      { id: 'a1', role: 'assistant', text: '', parentMessageId: first.parentMessageId, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
      { id: 't1', role: 'tool', text: 'pong', parentMessageId: 'a1', toolCallId: 'c1' }
    ]
  })
  assert.equal(clientBodies.length, 2)
  for (const body of clientBodies) {
    const userMsg = body.messages.find(m => m.role === 'user')
    const firstText = Array.isArray(userMsg.content) ? userMsg.content.find(p => p.type === 'text').text : userMsg.content
    const allText = Array.isArray(userMsg.content)
      ? userMsg.content.filter(p => p.type === 'text').map(p => p.text).join('\n')
      : userMsg.content
    assert.equal(allText.match(/【记忆B】喜欢手冲/g)?.length, 1)
    assert.ok(firstText.indexOf('【记忆B】喜欢手冲') < firstText.indexOf('帮我看图'))
    assert.ok(allText.indexOf('帮我看图') < allText.indexOf('Current time:'))
  }
  assert.doesNotMatch(clientBodies[1].messages.at(-1).content, /【记忆B】/)
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /【记忆B】/)
  }

  // 2. Core 集成：smart 分支（关键词不误触 + 工具回调不重复）+ 非 smart 分支（纯引用图空正文兜底 + 主备切换不重复）
  Config.modelProviders.api = [
    { id: 'api-1', name: 'Chat主', apiKey: 'k-api-1', openAiBaseUrl: 'https://api.example.com/v1', model: 'gpt-4o', promptPrefixOverride: 'API设定', apiStream: false, apiMaxToken: 4096, maxModelTokens: 16384 },
    { id: 'api-2', name: 'Chat备', apiKey: 'k-api-2', openAiBaseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', promptPrefixOverride: 'API设定', apiStream: false, apiMaxToken: 4096, maxModelTokens: 16384 }
  ]
  Config.defaultProviderId = 'api-1'
  Config.getCurrentTime = true
  Config.smartMode = true
  Config.enableMcp = true
  Config.providerInputControls = [
    { providerId: 'api-1', bindBotIds: [], enableContextInjection: false, enableMcp: true },
    { providerId: 'api-2', bindBotIds: [], enableContextInjection: false, enableMcp: true }
  ]
  mcpToolsFixture = [{ name: 'ping', isMcpTool: true, function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }]
  const e = { self_id: '10001', user_id: 'u1', isGroup: false, isMaster: true, msg: '你好', sender: { user_id: 'u1', nickname: '测试' }, reply: async () => {} }

  const smartBodies = []
  let smartCall = 0
  fetchHandler = async (_url, init) => {
    smartBodies.push(JSON.parse(init.body))
    smartCall++
    if (smartCall === 1) {
      return jsonResp({ id: 'c-1', choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'ping', arguments: '{}' } }] } }] })
    }
    return jsonResp({ id: 'c-2', choices: [{ message: { role: 'assistant', content: '智能完成' } }] })
  }
  const smartRes = await Core.sendMessage('普通提问', {}, 'api-1', e, {
    enableSmart: true,
    memoryBlock: '  【记忆】含关键词 Current time  '
  })
  assert.equal(smartRes.text, '智能完成')
  assert.equal(smartBodies.length, 2)
  assert.notEqual(smartBodies[0].tool_choice, 'required', 'memoryBlock 命中关键词不得触发 tool_choice=required')
  for (const body of smartBodies) {
    const userMsg = body.messages.find(m => m.role === 'user')
    assert.equal(userMsg.content.match(/【记忆】含关键词 Current time/g)?.length, 1)
    assert.ok(userMsg.content.indexOf('【记忆】含关键词 Current time') < userMsg.content.indexOf('普通提问'))
  }

  // 非 smart 分支 + 纯引用图空正文兜底 + 主备切换不重复
  Config.smartMode = false
  Config.fallbackProviderId = 'api-2'
  mockedQuotedMedias = [{ mimeType: 'image/png', data: 'CCCC' }]
  const fbBodies = []
  let fbAttempt = 0
  fetchHandler = async (_url, init) => {
    fbBodies.push(JSON.parse(init.body))
    fbAttempt++
    if (fbAttempt <= 2) throw new Error('主线路失败')
    return jsonResp({ id: 'c-fb', choices: [{ message: { role: 'assistant', content: '备用图答' } }] })
  }
  const fbRes = await Core.sendMessage('', {}, 'api-1', e, {
    allowFallback: true,
    enableSmart: false,
    memoryBlock: '【记忆】备用校验'
  })
  assert.equal(fbRes.text, '备用图答')
  assert.equal(fbBodies.length, 3)
  for (const body of fbBodies) {
    const userMsg = body.messages.find(m => m.role === 'user')
    const textPart = userMsg.content.find(p => p.type === 'text').text
    assert.equal(textPart.match(/【记忆】备用校验/g)?.length, 1)
    assert.match(textPart, /请描述这张图片/)
    assert.ok(textPart.indexOf('【记忆】备用校验') < textPart.indexOf('请描述这张图片'))
  }
})

test('票04 - Claude：经 option.memoryBlock 非破坏性前置拼接，补齐空正文引用图兜底、关键词不误触、工具回调与主备重试零污染不重复', async t => {
  const prevClaude = structuredClone(Config.modelProviders.claude)
  const prevDefault = Config.defaultProviderId
  const prevFallback = Config.fallbackProviderId
  const prevSmart = Config.smartMode
  const prevMcp = Config.enableMcp
  const prevControls = structuredClone(Config.providerInputControls)

  t.after(() => {
    Config.modelProviders.claude = prevClaude
    Config.defaultProviderId = prevDefault
    Config.fallbackProviderId = prevFallback
    Config.smartMode = prevSmart
    Config.enableMcp = prevMcp
    Config.providerInputControls = prevControls
    mcpToolsFixture = []
    mockedQuotedMedias = []
  })

  // 1. 客户端直测：工具回调跳过 tool_result + upsertMessage 零污染
  const store = new Map()
  const bodies = []
  let callIndex = 0
  const client = new ClaudeAPIClient({
    key: 'k-claude',
    baseUrl: 'https://claude.example.com',
    model: 'claude-3-7-sonnet',
    e: { sender: { user_id: 'u1' }, isMaster: true, reply: async () => {} },
    getMessageById: async id => store.get(id),
    upsertMessage: async m => { store.set(m.id, structuredClone(m)) },
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body))
      callIndex++
      if (callIndex === 1) {
        return jsonResp({ id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'ping', input: {} }] })
      }
      return jsonResp({ id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好了' }] })
    }
  })
  client.addTools([{ name: 'ping', function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }])
  await client.sendMessage('查一下', {
    system: '纯净Claude系统',
    memoryBlock: '【记忆C】用户住上海',
    timeContext: 'Current time: 2026-12-01 10:00:00.'
  })
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    const firstText = body.messages[0].content.find(b => b.type === 'text').text
    assert.equal(firstText.match(/【记忆C】用户住上海/g)?.length, 1)
    assert.ok(firstText.indexOf('【记忆C】用户住上海') < firstText.indexOf('查一下'))
    assert.ok(firstText.indexOf('查一下') < firstText.indexOf('Current time:'))
  }
  assert.doesNotMatch(JSON.stringify(bodies[1].messages.at(-1)), /【记忆C】/)
  for (const saved of store.values()) {
    assert.doesNotMatch(JSON.stringify(saved), /【记忆C】/)
  }

  // 2. Core 集成：关键词不误触 + 空正文引用图兜底「请描述这张图片」+ 主备切换不重复
  Config.modelProviders.claude = [
    { id: 'claude-1', name: 'Claude主', claudeApiKey: 'k-c1', claudeApiBaseUrl: 'https://claude.example.com', claudeApiModel: 'claude-3-7-sonnet', claudeSystemPrompt: 'Claude设定', claudeApiMaxToken: 4096 },
    { id: 'claude-2', name: 'Claude备', claudeApiKey: 'k-c2', claudeApiBaseUrl: 'https://claude.example.com', claudeApiModel: 'claude-3-5-sonnet', claudeSystemPrompt: 'Claude设定', claudeApiMaxToken: 4096 }
  ]
  Config.defaultProviderId = 'claude-1'
  Config.fallbackProviderId = 'claude-2'
  Config.smartMode = true
  Config.enableMcp = true
  Config.providerInputControls = [
    { providerId: 'claude-1', bindBotIds: [], enableContextInjection: false, enableMcp: true },
    { providerId: 'claude-2', bindBotIds: [], enableContextInjection: false, enableMcp: true }
  ]
  mcpToolsFixture = [{ name: 'ping', isMcpTool: true, function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }]
  mockedQuotedMedias = [{ mimeType: 'image/png', data: 'DDDD' }]
  const e = { self_id: '10001', user_id: 'u1', isGroup: false, isMaster: true, msg: '', sender: { user_id: 'u1', nickname: '测试' }, reply: async () => {} }

  const fbBodies = []
  let attempt = 0
  fetchHandler = async (_url, init) => {
    fbBodies.push(JSON.parse(init.body))
    attempt++
    if (attempt <= 2) throw new Error('Claude主失败')
    return jsonResp({ id: 'm-fb', role: 'assistant', content: [{ type: 'text', text: 'Claude备用图答' }] })
  }
  const res = await Core.sendMessage('', {}, 'claude-1', e, {
    allowFallback: true,
    enableSmart: true,
    memoryBlock: '【记忆C】含关键词 Current time'
  })
  assert.equal(res.text, 'Claude备用图答')
  assert.equal(fbBodies.length, 3)
  for (const body of fbBodies) {
    assert.equal(body.tool_choice?.type, 'auto', 'memoryBlock 命中关键词不得触发 Claude tool_choice=any')
    const firstText = body.messages[0].content.find(b => b.type === 'text').text
    assert.equal(firstText.match(/【记忆C】含关键词 Current time/g)?.length, 1)
    assert.match(firstText, /请描述这张图片/)
    assert.ok(firstText.indexOf('【记忆C】含关键词 Current time') < firstText.indexOf('请描述这张图片'))
  }
})

test('票04 - Responses：局部出站 initialInput 前置拼接，不改写历史、保留纯引用图兜底、关键词不误触、工具回调与主备重试不重复', async t => {
  const prevResp = structuredClone(Config.modelProviders.responses)
  const prevDefault = Config.defaultProviderId
  const prevFallback = Config.fallbackProviderId
  const prevSmart = Config.smartMode
  const prevMcp = Config.enableMcp
  const prevControls = structuredClone(Config.providerInputControls)

  t.after(() => {
    Config.modelProviders.responses = prevResp
    Config.defaultProviderId = prevDefault
    Config.fallbackProviderId = prevFallback
    Config.smartMode = prevSmart
    Config.enableMcp = prevMcp
    Config.providerInputControls = prevControls
    mcpToolsFixture = []
    mockedQuotedMedias = []
  })

  Config.modelProviders.responses = [
    { id: 'resp-1', name: 'Resp主', responsesApiKey: 'k-r1', responsesApiBaseUrl: 'https://resp.example.com/v1', responsesModel: 'o3', responsesSystemPrompt: 'Resp设定', responsesStore: false, responsesApiMaxToken: 4096, responsesMaxModelTokens: 16384 },
    { id: 'resp-2', name: 'Resp备', responsesApiKey: 'k-r2', responsesApiBaseUrl: 'https://resp.example.com/v1', responsesModel: 'o3-mini', responsesSystemPrompt: 'Resp设定', responsesStore: false, responsesApiMaxToken: 4096, responsesMaxModelTokens: 16384 }
  ]
  Config.defaultProviderId = 'resp-1'
  Config.fallbackProviderId = ''
  Config.smartMode = true
  Config.enableMcp = true
  Config.providerInputControls = [
    { providerId: 'resp-1', bindBotIds: [], enableContextInjection: false, enableMcp: true },
    { providerId: 'resp-2', bindBotIds: [], enableContextInjection: false, enableMcp: true }
  ]
  mcpToolsFixture = [{ name: 'ping', isMcpTool: true, function: () => ({ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }), func: async () => 'pong' }]
  const e = { self_id: '10001', user_id: 'u1', isGroup: false, isMaster: true, msg: '你好', sender: { user_id: 'u1', nickname: '测试' }, reply: async () => {} }

  // 1. 工具回调轮 + 关键词不误触 + conversation.messages 不被改写
  const historyMessages = [{ role: 'user', content: '上一轮问题' }, { role: 'assistant', content: '上一轮回答' }]
  const historySnapshot = JSON.stringify(historyMessages)
  const toolBodies = []
  let callIndex = 0
  fetchHandler = async (_url, init) => {
    toolBodies.push(JSON.parse(init.body))
    callIndex++
    if (callIndex === 1) {
      return jsonResp({ id: 'r1', output: [{ type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '{}' }] })
    }
    return jsonResp({ id: 'r2', output_text: 'Resp完成', output: [] })
  }
  const res = await Core.sendMessage('继续聊', { messages: historyMessages }, 'resp-1', e, {
    enableSmart: true,
    memoryBlock: '【记忆R】含关键词 Current time'
  })
  assert.equal(res.text, 'Resp完成')
  assert.equal(JSON.stringify(historyMessages), historySnapshot, '不得改写 conversation.messages')
  assert.equal(toolBodies.length, 2)
  assert.notEqual(toolBodies[0].tool_choice, 'required', 'memoryBlock 命中关键词不得触发 Responses tool_choice=required')
  for (const body of toolBodies) {
    const userItem = body.input[2]
    assert.equal(userItem.content.match(/【记忆R】含关键词 Current time/g)?.length, 1)
    assert.ok(userItem.content.indexOf('【记忆R】含关键词 Current time') < userItem.content.indexOf('继续聊'))
  }

  // 2. 空正文纯引用图兜底 + 主备切换不重复
  Config.fallbackProviderId = 'resp-2'
  mockedQuotedMedias = [{ mimeType: 'image/png', data: 'EEEE' }]
  const fbBodies = []
  let attempt = 0
  fetchHandler = async (_url, init) => {
    fbBodies.push(JSON.parse(init.body))
    attempt++
    if (attempt <= 2) throw new Error('Resp主失败')
    return jsonResp({ id: 'r-fb', output_text: 'Resp备用图答', output: [] })
  }
  const fbRes = await Core.sendMessage('', {}, 'resp-1', e, {
    allowFallback: true,
    enableSmart: false,
    memoryBlock: '【记忆R】备用校验'
  })
  assert.equal(fbRes.text, 'Resp备用图答')
  assert.equal(fbBodies.length, 3)
  for (const body of fbBodies) {
    const textItem = body.input[0].content.find(c => c.type === 'input_text')
    assert.equal(textItem.text.match(/【记忆R】备用校验/g)?.length, 1)
    assert.match(textItem.text, /请描述这张图片/)
    assert.ok(textItem.text.indexOf('【记忆R】备用校验') < textItem.text.indexOf('请描述这张图片'))
  }
})
