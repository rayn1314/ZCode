/**
 * 思考翻译的会话级内存缓存（规格 §所有权与不变式 7、§请求边界）。
 *
 * 译文不持久化：重开会话重新翻译是这个功能接受的代价。缓存只有一份模块级所有者，
 * 组件不得各自持有副本；键是内容寻址的，所以同一段原文在重复出现时能直接复用。
 */

/** 单个会话最多保留的译文条数；超出按最久未用淘汰。 */
const MAX_ENTRIES_PER_SESSION = 400;
/** 最多保留的会话数；切走很久的会话整体丢弃，避免长期运行涨内存。 */
const MAX_SESSIONS = 20;

const cacheBySession = new Map<string, Map<string, string>>();

/** 内容寻址键：与服务端的 single-flight 键同构，避免同一段文本被重复计费。 */
export function buildReasoningTranslationCacheKey(params: {
  provider: string;
  targetLanguage: string;
  text: string;
}): string {
  return `${params.provider}|${params.targetLanguage}|${fnv1a(params.text)}`;
}

function touchSession(sessionKey: string): Map<string, string> {
  const existing = cacheBySession.get(sessionKey);
  if (existing) {
    // 重新插入把自己挪到 Map 尾部，维持"尾部最新"的 LRU 顺序。
    cacheBySession.delete(sessionKey);
    cacheBySession.set(sessionKey, existing);
    return existing;
  }
  const created = new Map<string, string>();
  cacheBySession.set(sessionKey, created);
  while (cacheBySession.size > MAX_SESSIONS) {
    const oldest = cacheBySession.keys().next().value;
    if (oldest === undefined) break;
    cacheBySession.delete(oldest);
  }
  return created;
}

export function readReasoningTranslation(sessionKey: string, cacheKey: string): string | undefined {
  const session = cacheBySession.get(sessionKey);
  if (!session) return undefined;
  const value = session.get(cacheKey);
  if (value === undefined) return undefined;
  session.delete(cacheKey);
  session.set(cacheKey, value);
  return value;
}

export function writeReasoningTranslation(
  sessionKey: string,
  cacheKey: string,
  translation: string,
): void {
  const session = touchSession(sessionKey);
  session.delete(cacheKey);
  session.set(cacheKey, translation);
  while (session.size > MAX_ENTRIES_PER_SESSION) {
    const oldest = session.keys().next().value;
    if (oldest === undefined) break;
    session.delete(oldest);
  }
}

/** 只给测试用：模块级缓存必须能在用例之间清干净。 */
export function resetReasoningTranslationCache(): void {
  cacheBySession.clear();
}

/** FNV-1a 32 位：只用于内存键，不需要抗碰撞到"永不冲突"的程度，但足够短且稳定。 */
function fnv1a(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}
