/**
 * 只解析并裁剪 PTC 的 `tools:sdk` 提示段文本；不碰注册表、权限或执行绑定。
 *
 * 文本格式来自本机 DSH 0.4.0-rc.2 `dsh-tool-registry-ptc/src/ts-types.ts` 的
 * `renderToolsSdk`：固定说明 + 公共 TS 头 + 每个工具一个
 *   Available `run_code` tool `<name>`:
 *   [空行 + 单行描述]
 *   ```ts
 *   tools.<name>: (args: ...) => Promise<...>
 *   ```
 * 只要任一块或整体结构认不出来，就原样返回输入文本（不猜、不整段替换）。
 */

const TOOL_PHRASE = 'Available `run_code` tool `'
const HEADING_PREFIX = '\n\n' + TOOL_PHRASE
const BLOCK = /^Available `run_code` tool `((?:[^`\\]|\\.)*)`:(?:\n\n([^\n]*))?\n```ts\n([\s\S]*)\n```$/
const SPLIT = /\n\n(?=Available `run_code` tool `)/

function unescapeName(value) {
  return value.replace(/\\([`\\])/g, '$1')
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

// 标题名必须与签名里真正暴露的绑定名一致；不认识或对不上都算结构不可信。
function signatureName(signature) {
  const separator = signature.indexOf(': (args:')
  if (separator < 0) return null
  const binding = signature.slice(0, separator)
  if (binding.startsWith('tools.')) {
    const name = binding.slice(6)
    return IDENTIFIER.test(name) ? name : null
  }
  if (binding.startsWith('tools[')) {
    const expression = binding.slice(6)
    if (!expression.endsWith(']')) return null
    try {
      const name = JSON.parse(expression.slice(0, -1))
      return typeof name === 'string' ? name : null
    } catch {
      return null
    }
  }
  return null
}

function validSignature(signature) {
  return (signature.startsWith('tools.') || signature.startsWith('tools['))
    && signature.includes(': (args:')
    && signature.includes('=> Promise<')
}

/**
 * 解析规范的 tools:sdk 文本。解析失败返回 null；没有工具块时返回空 blocks。
 * 保留 prefix 与每个 block 的原始文本，重拼时不改写保留块。
 */
export function parseToolsSdk(text) {
  if (typeof text !== 'string') return null
  if (!text.includes(TOOL_PHRASE)) return { prefix: text, blocks: [] }
  const first = text.indexOf(HEADING_PREFIX)
  if (first < 0) return null
  const prefix = text.slice(0, first)
  if (!prefix.includes('Program-only SDK bindings:') || !prefix.includes('```ts\n')) return null
  // 公共头只能有那一组 ```ts 围栏（2 个 ```）；多出来说明首个工具块的标题已被改写，
  // 我们的分块起点其实落到了后面的块上。这种情况整体判为认不出，原样返回。
  if (prefix.split('```').length !== 3 || !prefix.trimEnd().endsWith('```')) return null
  const tail = text.slice(first + 2)
  const parts = tail.split(SPLIT)
  const blocks = []
  for (const raw of parts) {
    const match = BLOCK.exec(raw)
    if (!match) return null
    const signature = match[3]
    // 签名块里不允许再出现工具标题或空行：否则说明有块被整体吞进上一个块的签名里（结构已变，原样返回）。
    if (signature.includes(TOOL_PHRASE) || signature.includes('\n\n')) return null
    if (!validSignature(signature)) return null
    const name = unescapeName(match[1])
    if (signatureName(signature) !== name) return null
    blocks.push({ name, raw })
  }
  return { prefix, blocks }
}

/**
 * 从 tools:sdk 文本里移除名单内工具块，保留 preamble 与其余块逐字节不变。
 * 名单为空、没命中、或任何结构/异常问题都返回原字符串。
 */
export function filterToolsSdk(text, hiddenTools) {
  const hidden = hiddenTools instanceof Set ? hiddenTools : new Set(Array.isArray(hiddenTools) ? hiddenTools : [])
  if (!hidden.size || typeof text !== 'string' || !text.includes(TOOL_PHRASE)) return text
  let parsed
  try {
    parsed = parseToolsSdk(text)
  } catch {
    return text
  }
  if (!parsed || !parsed.blocks.length) return text
  const kept = parsed.blocks.filter(block => !hidden.has(block.name))
  if (kept.length === parsed.blocks.length) return text
  try {
    return kept.length
      ? parsed.prefix + '\n\n' + kept.map(block => block.raw).join('\n\n')
      : parsed.prefix
  } catch {
    return text
  }
}
