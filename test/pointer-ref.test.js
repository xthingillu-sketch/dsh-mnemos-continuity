import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  parsePointerRef,
  POINTER_REF_MAX_LENGTH,
  POINTER_REF_MAX_SEGMENT_LENGTH,
} from '../src/pointer-ref.js'

const INVALID = { ok: false, code: 'INVALID_REF' }

function rejects(values, label) {
  for (const value of values) {
    const shown = typeof value === 'string' ? JSON.stringify(value) : String(value)
    assert.deepEqual(parsePointerRef(value), INVALID, `${label}: ${shown}`)
  }
}

function pathOfLength(length) {
  const parts = []
  let left = length
  while (left > 0) {
    if (left <= POINTER_REF_MAX_SEGMENT_LENGTH) {
      parts.push('a'.repeat(left))
      left = 0
    } else {
      parts.push('a'.repeat(POINTER_REF_MAX_SEGMENT_LENGTH))
      left -= POINTER_REF_MAX_SEGMENT_LENGTH + 1
    }
  }
  return parts.join('/')
}

test('only exact primitive ptr: strings enter the parser; all other inputs stay legacy', () => {
  const legacy = [
    '00000000-0000-4000-8000-000000000000', '', 'ptr', 'ptr', 'PTR:global/x',
    ' ptr:global/x', 'ptr :global/x', 'ptr;global/x', 'open:ptr:global/x',
    'skill:demo', 'task:t-1', '示例 ptr:global/x', null, undefined, 0, 42,
    {}, [], new String('ptr:global/x'),
  ]
  for (const value of legacy) assert.equal(parsePointerRef(value), null, String(value))
  // 只要前缀精确匹配，就不退回普通输入：空地址是格式错误。
  assert.deepEqual(parsePointerRef('ptr:'), INVALID)
})

test('parses global and session refs into the exact minimal shape', () => {
  const global = parsePointerRef('ptr:global/x')
  assert.deepEqual(global, { ok: true, id: 'ptr:global/x', scope: 'global', path: 'x' })
  assert.equal(Object.hasOwn(global, 'rev'), false)
  assert.equal(Object.hasOwn(global, 'key'), false)

  assert.deepEqual(parsePointerRef('ptr:session/thread'),
    { ok: true, id: 'ptr:session/thread', scope: 'session', path: 'thread' })
})

test('task refs require a taskId plus at least one nonempty path segment', () => {
  assert.deepEqual(parsePointerRef('ptr:task/T/discussion'),
    { ok: true, id: 'ptr:task/T/discussion', scope: 'task', path: 'T/discussion' })
  assert.deepEqual(parsePointerRef('ptr:task/task-7/讨论/材料#下一步'),
    { ok: true, id: 'ptr:task/task-7/讨论/材料', scope: 'task', path: 'task-7/讨论/材料', key: '下一步' })
  assert.deepEqual(parsePointerRef('ptr:task/t-1/discussion@18#决定'),
    { ok: true, id: 'ptr:task/t-1/discussion', scope: 'task', path: 't-1/discussion', rev: 18, key: '决定' })

  rejects([
    'ptr:task', 'ptr:task/', 'ptr:task/T', 'ptr:task/T/', 'ptr:task/T//x',
    'ptr:task/T@1', 'ptr:task/T#key', 'ptr:task//x', 'ptr:task/T/.',
    'ptr:task/T/..', 'ptr:task/./x', 'ptr:task/../x',
  ], 'task needs taskId/path')
})

test('session-id accepts a single canonical pointer UUID with standard read selectors', () => {
  const path = '11223344-aabb-44cc-9def-123456789abc'
  const id = `ptr:session-id/${path}`
  assert.deepEqual(parsePointerRef(id+'@2#x'), { ok:true, id, scope:'session-id', path, rev:2, key:'x' })
  rejects([id+'/x', 'ptr:session-id/thread', 'ptr:session-id/'+path.toUpperCase()], 'shared address')
})

test('scope names are closed and case-sensitive', () => {
  rejects([
    'ptr:/x', 'ptr:global', 'ptr:session', 'ptr:globalx/x', 'ptr:session.x/y',
    'ptr:project/p/x', 'ptr:user/u/x', 'ptr:unknown/x', 'ptr:Global/x',
    'ptr:SESSION/x', 'ptr:Task/T/x', 'ptr:glo bal/x', 'ptr:global@1/x',
    'ptr:global#key/x', 'ptr:global:x/a',
  ], 'scope')
})

test('NFC normalizes the entire output, including id, path and key, idempotently', () => {
  const decomposed = 'ptr:global/cafe\u0301/窗口/e\u0301@7#re\u0301sume\u0301'
  const composed = 'ptr:global/café/窗口/é@7#résumé'
  const actual = parsePointerRef(decomposed)
  assert.deepEqual(actual, {
    ok: true, id: 'ptr:global/café/窗口/é', scope: 'global',
    path: 'café/窗口/é', rev: 7, key: 'résumé',
  })
  assert.deepEqual(actual, parsePointerRef(composed))
  assert.equal(actual.id.normalize('NFC'), actual.id)
  assert.equal(actual.path.normalize('NFC'), actual.path)
  assert.equal(actual.key.normalize('NFC'), actual.key)
  assert.deepEqual(parsePointerRef(actual.id),
    { ok: true, id: actual.id, scope: 'global', path: actual.path })
  assert.equal(parsePointerRef(composed).id, actual.id)
})

test('paths and keys remain case-sensitive; no case folding is applied', () => {
  const upper = parsePointerRef('ptr:global/Window/Recent#Thread')
  const lower = parsePointerRef('ptr:global/window/recent#thread')
  assert.equal(upper.id, 'ptr:global/Window/Recent')
  assert.equal(upper.path, 'Window/Recent')
  assert.equal(upper.key, 'Thread')
  assert.equal(lower.id, 'ptr:global/window/recent')
  assert.notEqual(upper.id, lower.id)
  assert.notEqual(upper.key, lower.key)
})

test('multi-segment paths, Unicode names and non-reserved punctuation are literal', () => {
  assert.deepEqual(parsePointerRef('ptr:global/身份/窗口/最近'),
    { ok: true, id: 'ptr:global/身份/窗口/最近', scope: 'global', path: '身份/窗口/最近' })
  assert.deepEqual(parsePointerRef('ptr:global/release-1.2/_ok/~卡/😀'),
    { ok: true, id: 'ptr:global/release-1.2/_ok/~卡/😀', scope: 'global', path: 'release-1.2/_ok/~卡/😀' })
  const punctuated = 'ptr:global/资料,版本(二)，三（四）#键,甲(乙)，丙（丁）'
  assert.deepEqual(parsePointerRef(punctuated), {
    ok: true, id: 'ptr:global/资料,版本(二)，三（四）', scope: 'global',
    path: '资料,版本(二)，三（四）', key: '键,甲(乙)，丙（丁）',
  })
})

test('dot-containing names are allowed; only exact dot segments are dot paths', () => {
  for (const name of ['.draft', 'v1.2', 'a..b', '...']) {
    assert.deepEqual(parsePointerRef(`ptr:global/${name}`),
      { ok: true, id: `ptr:global/${name}`, scope: 'global', path: name }, name)
    assert.deepEqual(parsePointerRef(`ptr:global/folder#${name}`),
      { ok: true, id: 'ptr:global/folder', scope: 'global', path: 'folder', key: name }, name)
  }
})

test('rejects empty segments and exact dot paths in paths and keys', () => {
  rejects([
    'ptr:global/', 'ptr:global//', 'ptr:global//a', 'ptr:global/a//b',
    'ptr:global/a/', 'ptr:global/a///b', 'ptr:session/', 'ptr:session//thread',
    'ptr:global/.', 'ptr:global/..', 'ptr:global/./a', 'ptr:global/../a',
    'ptr:global/a/./b', 'ptr:global/a/../b', 'ptr:global/a/.', 'ptr:global/a/..',
    'ptr:session/./x', 'ptr:session/../x', 'ptr:global/a#.', 'ptr:global/a#..',
    'ptr:global/a@1#.', 'ptr:global/a@1#..', 'ptr:global/..@1#key',
  ], 'empty/dot')
})

test('revision is a canonical positive safe integer and is optional', () => {
  for (const n of [1, 18, 42, Number.MAX_SAFE_INTEGER]) {
    const parsed = parsePointerRef(`ptr:global/current@${n}`)
    assert.deepEqual(parsed, { ok: true, id: 'ptr:global/current', scope: 'global', path: 'current', rev: n })
    assert.equal(typeof parsed.rev, 'number')
    assert.equal(Number.isSafeInteger(parsed.rev), true)
    assert.equal(parsed.id.includes('@'), false)
    assert.equal(parsed.path.includes('@'), false)
    assert.equal(Object.hasOwn(parsed, 'key'), false)
  }
  assert.deepEqual(parsePointerRef('ptr:session/thread@001'), INVALID)
})

test('rejects zero, negatives, signs, fractions, exponents, leading zeros and unsafe revs', () => {
  const bad = [
    '0', '00', '01', '-1', '+1', '1.0', '1e3', '0x10', ' 1', '1 ', '1\n',
    'NaN', 'Infinity', 'true', '1x', '١', '１', '', '@1', '1@2',
    '9007199254740992', '9007199254740993', '999999999999999999999999999999999999999999',
  ]
  rejects(bad.map(raw => `ptr:global/a@${raw}`), 'revision')
  rejects(['ptr:global/@1', 'ptr:global/a@1/b', 'ptr:global/a@1@2', 'ptr:global/a@@1'], 'revision placement')
})

test('#key is parsed after optional revision, normalized and case-sensitive', () => {
  assert.deepEqual(parsePointerRef('ptr:global/window/recent#mnemos'),
    { ok: true, id: 'ptr:global/window/recent', scope: 'global', path: 'window/recent', key: 'mnemos' })
  assert.deepEqual(parsePointerRef('ptr:global/window/recent@18#mnemos'),
    { ok: true, id: 'ptr:global/window/recent', scope: 'global', path: 'window/recent', rev: 18, key: 'mnemos' })
  assert.deepEqual(parsePointerRef('ptr:session/s/线程#视频'),
    { ok: true, id: 'ptr:session/s/线程', scope: 'session', path: 's/线程', key: '视频' })
  assert.deepEqual(parsePointerRef('ptr:session/s/card@7#123'),
    { ok: true, id: 'ptr:session/s/card', scope: 'session', path: 's/card', rev: 7, key: '123' })
})

test('rejects empty keys and delimiter ambiguity in #key, @rev and reserved characters', () => {
  rejects([
    'ptr:global/a#', 'ptr:global/a@1#', 'ptr:global/a##', 'ptr:global/a#k#j',
    'ptr:global/a#k@1', 'ptr:global/a#k@1#j', 'ptr:global/a@1#k@2',
    'ptr:global/a@1#k#2', 'ptr:global/a#k/j', 'ptr:global/a#k\\j',
    'ptr:global/a#k:j', 'ptr:global/a#k@j', 'ptr:global/a#@1',
    'ptr:global/a:b', 'ptr:global/a\\b', 'ptr:global/a@b', 'ptr:global/a@1b',
    'ptr:global/a@b/c', 'ptr:global/a@1b/c', 'ptr:global/a#b/c',
    'ptr:global/a#/b', 'ptr:global/a@1#/b', 'ptr:global/a@1#.',
  ], 'reserved/ambiguous')
})

test('rejects Unicode whitespace, controls, formats and separators in paths and keys', () => {
  const forbidden = [
    ['SPACE', ' '], ['NO-BREAK SPACE', '\u00a0'], ['IDEOGRAPHIC SPACE', '\u3000'],
    ['TAB', '\t'], ['LF', '\n'], ['CR', '\r'], ['NUL', '\u0000'],
    ['US', '\u001f'], ['DEL', '\u007f'], ['NEL', '\u0085'],
    ['LINE SEPARATOR', '\u2028'], ['PARAGRAPH SEPARATOR', '\u2029'],
    ['BOM', '\ufeff'], ['ZERO WIDTH SPACE', '\u200b'], ['ZWJ', '\u200d'],
    ['RLO', '\u202e'], ['LRI', '\u2066'], ['SOFT HYPHEN', '\u00ad'],
  ]
  for (const [name, ch] of forbidden) {
    rejects([`ptr:global/a${ch}b`, `ptr:global/${ch}a`, `ptr:global/a${ch}`], `${name} path`)
    rejects([`ptr:global/a#k${ch}b`, `ptr:global/a#${ch}k`, `ptr:global/a#k${ch}`], `${name} key`)
  }
  assert.deepEqual(parsePointerRef('ptr:global/a '), INVALID)
  assert.equal(parsePointerRef(' ptr:global/a'), null)
})

test('rejects lone surrogate code units but accepts a well-formed non-BMP scalar', () => {
  for (const ch of ['\ud800', '\udbff', '\udc00', '\udfff']) {
    rejects([`ptr:global/a${ch}b`, `ptr:global/a#k${ch}b`], 'lone surrogate')
  }
  assert.deepEqual(parsePointerRef('ptr:global/😀'),
    { ok: true, id: 'ptr:global/😀', scope: 'global', path: '😀' })
})

test('length limits: 128 UTF-16 units per segment/key and 512 for the normalized whole', () => {
  const maxSeg = 'a'.repeat(POINTER_REF_MAX_SEGMENT_LENGTH)
  const overSeg = maxSeg + 'a'
  assert.deepEqual(parsePointerRef(`ptr:global/${maxSeg}`),
    { ok: true, id: `ptr:global/${maxSeg}`, scope: 'global', path: maxSeg })
  rejects([
    `ptr:global/${overSeg}`, `ptr:global/${maxSeg}/${overSeg}`,
    `ptr:session/${overSeg}`, `ptr:global/x#${maxSeg}a`,
    `ptr:task/${overSeg}/x`, `ptr:task/${maxSeg}/${overSeg}`,
  ], 'segment boundary')
  assert.equal(parsePointerRef(`ptr:global/${maxSeg}/${maxSeg}`).ok, true)
  assert.equal(parsePointerRef(`ptr:global/x#${maxSeg}`).ok, true)
  assert.equal(parsePointerRef(`ptr:task/${maxSeg}/${maxSeg}`).ok, true)

  const prefix = 'ptr:global/'
  assert.equal(POINTER_REF_MAX_LENGTH, 512)
  const path501 = pathOfLength(501)
  const atMax = prefix + path501
  assert.equal(atMax.length, 512)
  assert.deepEqual(parsePointerRef(atMax),
    { ok: true, id: atMax, scope: 'global', path: path501 })
  rejects([atMax + 'a', atMax + '@1', atMax + '#k'], 'whole boundary')

  const path497 = pathOfLength(497)
  const exactWithSuffix = prefix + path497 + '@1#k'
  assert.equal(exactWithSuffix.length, 512)
  assert.deepEqual(parsePointerRef(exactWithSuffix),
    { ok: true, id: prefix + path497, scope: 'global', path: path497, rev: 1, key: 'k' })
  assert.equal((prefix + pathOfLength(498) + '@1#k').length, 513)
  rejects([prefix + pathOfLength(498) + '@1#k'], 'whole boundary incl suffix')
})

test('length is checked after NFC, both for the whole address and a key', () => {
  const prefix = 'ptr:global/'
  const path501 = pathOfLength(501)
  const normalized = prefix + path501.slice(0, -1) + 'é'
  const decomposed = prefix + path501.slice(0, -1) + 'e\u0301'
  assert.equal(normalized.length, 512)
  assert.equal(decomposed.length, 513)
  assert.equal(normalized.normalize('NFC'), normalized)
  assert.deepEqual(parsePointerRef(decomposed), parsePointerRef(normalized))
  assert.equal(parsePointerRef(decomposed).ok, true)

  const key128 = 'é'.repeat(POINTER_REF_MAX_SEGMENT_LENGTH)
  const keyDecomposed = 'e\u0301'.repeat(POINTER_REF_MAX_SEGMENT_LENGTH)
  assert.equal(keyDecomposed.length, 256)
  assert.deepEqual(parsePointerRef(`ptr:global/x#${keyDecomposed}`),
    { ok: true, id: 'ptr:global/x', scope: 'global', path: 'x', key: key128 })
  rejects([`ptr:global/x#${key128}é`], 'key boundary after NFC')
})
