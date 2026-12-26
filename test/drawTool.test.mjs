import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

globalThis.logger = { info () {}, error: console.error }
const gallery = []
mock.module('../utils/config.js', { namedExports: { Config: {} } })
mock.module('../utils/paimonFuction.js', {
  namedExports: { extractCharacterName: prompt => ({ charactersName: '', processedTags: prompt }) }
})
mock.module('../utils/tools/PromptGalleryRecorder.js', {
  namedExports: {
    isGalleryEnabled: () => true,
    getGalleryTagsParameter: () => null,
    wrapReplyForGallery: e => {
      const capturedImages = []
      return { new_e: { ...e, reply: image => capturedImages.push(image) }, capturedImages }
    },
    pushToGallery: async entry => gallery.push(entry)
  }
})

// 兄弟插件可能未安装，直接把动态导入指向内存里的插件桩。
const stub = `
  export class SF_Painting {
    sf_draw(e) { return e.draw() }
    gg_select_and_chat(e) { return e.draw() }
    sf_select_and_chat(e) { return e.draw() }
  }
  export class MJ_Painting { mj_draw(e) { return e.draw() } }
  export class Jimeng { call_Jimeng_Api(e) { return e.draw() } }
  export class DD_Painting { dd_custom_command(e) { return e.draw() } }
`
registerHooks({
  resolve (specifier, context, nextResolve) {
    if (specifier.startsWith('../../../siliconflow-plugin/apps/')) {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stub) }
    }
    return nextResolve(specifier, context)
  }
})

const { APTool } = await import('../utils/tools/APTool.js')
const tool = new APTool()
const queued = ['siliconflow-paint', 'Midjourney-paint', 'Niji-Journey']
const synchronous = ['Jimeng-paint', 'Jimeng-videoGeneration', 'sf-dd-paint', 'gemini-Image-gg', 'gpt-Image-2-ss']

async function draw (plugin, result) {
  gallery.length = 0
  let calls = 0
  const receipt = await tool.func({ prompt: 'cat', plugin }, {
    draw () {
      calls++
      this.reply('preview')
      return result
    }
  })
  assert.equal(calls, 1, plugin)
  return receipt
}

test('插件明确失败时不报成功、不自动重画，也不推送已捕获的图片', async () => {
  for (const plugin of [...queued, ...synchronous]) {
    const receipt = await draw(plugin, false)
    assert.match(receipt, /^Error:/, plugin)
    assert.match(receipt, /do not retry automatically/i)
    assert.doesNotMatch(receipt, /success|has been sent/i)
    assert.deepEqual(gallery, [])
  }
})

test('SF 绘画和普通 MJ/Niji 受理后不宣称完成，也不推送预览图', async () => {
  for (const plugin of queued) {
    for (const result of [true, undefined]) {
      const receipt = await draw(plugin, result)
      assert.match(receipt, /accepted/i)
      assert.doesNotMatch(receipt, /success|has been sent/i)
      assert.deepEqual(gallery, [])
    }
  }
})

test('同步生成保留无返回值兼容性并推送已捕获的图片', async () => {
  for (const plugin of synchronous) {
    for (const result of [true, undefined]) {
      assert.match(await draw(plugin, result), /success/i)
      assert.deepEqual(gallery.map(entry => entry.images), [['preview']])
    }
  }
})
