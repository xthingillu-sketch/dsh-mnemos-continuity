/**
 * Mnemos 指针地址语法：`ptr:<scope>/<path>[@rev][#key]`。
 *
 * 本模块只做纯语法解析，不查库、不授权、不触碰任何数据目录。
 * 三种作用域：global、session、task。session-id 是会话指针的只读别名，
 * 不是可写命名空间。实际共享资格由存储层按创建时的标记核实。
 *
 * 规则（与实施草案 §1 及本任务锁定契约一致）：
 * - 只解析以精确小写 `ptr:` 开头的字符串；其他输入返回 null，交给旧 UUID 路径。
 * - 先把整串按 NFC 规范化，再切分、校验并产出；不做 NFKC/大小写折叠。
 * - NFC 后整串最多 512 个 UTF-16 码元；每个路径段、任务首段 taskId 和 #key
 *   各最多 128 个 UTF-16 码元。
 * - 路径是一个或多个非空 `/` 分段；task 至少两段：taskId + 非空路径。
 * - 分段及 key 不得是精确的 `.` 或 `..`；`.draft`、`a.b`、`...` 是普通字面名。
 * - 空白、控制字符、格式字符（含零宽/双向控制）、未配对代理项一律拒绝。
 * - 保留分隔符 `@ # / \\ :` 不得作为字面字符出现在路径分段或 key 中。
 *   其他 Unicode 标点（例如 ASCII `,()` 与全角 `，（）`）按字面字符保留。
 * - 修订号仅接受规范十进制正整数，不接前导零、符号、小数、指数或超出安全整数。
 *   key 只能出现在可选修订号之后；空 key、重复分隔符和错序均拒绝。
 * - 返回的 id 是不含 @修订/#key 的 NFC 基础名；path 是作用域后的 NFC 基础路径。
 */

/** 规范化后整串的最大长度（UTF-16 码元）。 */
export const POINTER_REF_MAX_LENGTH = 512

/** 规范化后各路径段与 key 的最大长度（UTF-16 码元）。 */
export const POINTER_REF_MAX_SEGMENT_LENGTH = 128

const PREFIX = 'ptr:'
const SCOPES = new Set(['global', 'session', 'session-id', 'task'])
const SHARE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const REVISION = /^[1-9][0-9]*$/
// 分段内 '/' 由分割处理，但仍列入保留字符，保证 key 也走同一校验。
const FORBIDDEN_IN_NAME = /[@#/\\:\p{White_Space}\p{Cc}\p{Cf}\p{Cs}]/u

function invalid() {
  return { ok: false, code: 'INVALID_REF' }
}

function validName(part) {
  return Boolean(part) && part !== '.' && part !== '..' &&
    part.length <= POINTER_REF_MAX_SEGMENT_LENGTH && !FORBIDDEN_IN_NAME.test(part)
}

/**
 * 解析一个指针地址。
 *
 * @param {unknown} id 模型传入的地址；仅原始字符串会被解析。
 * @returns {null | {ok:false,code:'INVALID_REF'} |
 *   {ok:true,id:string,scope:'global'|'session'|'session-id'|'task',path:string,rev?:number,key?:string}}
 *   null：不是 `ptr:` 输入；INVALID_REF：看起来是指针但语法不合法；
 *   ok：id/path/key 为 NFC，包含 rev 时为正安全整数。
 */
export function parsePointerRef(id) {
  if (typeof id !== 'string' || !id.startsWith(PREFIX)) return null
  if (!id.isWellFormed()) return invalid()

  const normalized = id.normalize('NFC')
  if (normalized.length > POINTER_REF_MAX_LENGTH) return invalid()

  const rest = normalized.slice(PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash === -1) return invalid()
  const scope = rest.slice(0, slash)
  if (!SCOPES.has(scope)) return invalid()

  let body = rest.slice(slash + 1)
  let key
  const hash = body.indexOf('#')
  if (hash !== -1) {
    if (body.indexOf('#', hash + 1) !== -1) return invalid()
    const rawKey = body.slice(hash + 1)
    if (!validName(rawKey)) return invalid()
    key = rawKey
    body = body.slice(0, hash)
  }

  let rev
  const at = body.indexOf('@')
  if (at !== -1) {
    if (body.indexOf('@', at + 1) !== -1) return invalid()
    const rawRev = body.slice(at + 1)
    if (!REVISION.test(rawRev)) return invalid()
    rev = Number(rawRev)
    if (!Number.isSafeInteger(rev) || rev < 1) return invalid()
    body = body.slice(0, at)
  }

  if (scope === 'session-id' && !SHARE_ID.test(body)) return invalid()
  const parts = body.split('/')
  // task 的路径首段是 taskId，后面必须还有至少一个实际路径段。
  if (parts.length < (scope === 'task' ? 2 : 1)) return invalid()
  if (!parts.every(validName)) return invalid()

  const baseId = `${PREFIX}${scope}/${body}`
  const result = { ok: true, id: baseId, scope, path: body }
  if (rev !== undefined) result.rev = rev
  if (key !== undefined) result.key = key
  return result
}
