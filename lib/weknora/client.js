import { db } from '@/lib/db/index';

/**
 * WeKnora 客户端: 唯一知道 WeKnora HTTP 接口与鉴权细节的模块。
 * 凭据只存在服务端(WeknoraConfig 表), 浏览器一律经由 /api/weknora/* 代理访问。
 */

const REQUEST_TIMEOUT = 15000;
const CONFIG_ID = 'default';
// 密码模式下登录态的本地缓存时长, 过期或遇到 401 时重新登录
const TOKEN_TTL = 50 * 60 * 1000;

const tokenCache = { token: '', expiresAt: 0, fingerprint: '' };

/**
 * 构造带上游状态码的错误, 供代理路由原样透传(409 冲突依赖 message 中的状态码)
 * @param {number} status - 上游 HTTP 状态码
 * @param {string} message - 错误描述
 * @returns {Error}
 */
function weknoraError(status, message) {
  const error = new Error(`WeKnora ${status}: ${message}`);
  error.status = status;
  return error;
}

/**
 * 去掉结尾斜杠, 避免拼出 //api/v1 这类路径
 * @param {string} baseUrl
 * @returns {string}
 */
function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || '').replace(/\/+$/, '');
}

/**
 * 校验并规整连接配置, 只保留当前认证方式需要的凭据
 * @param {Object} config - 原始配置
 * @param {string} config.baseUrl - WeKnora 服务地址
 * @param {string} config.authMode - password | apikey | token
 * @param {string} [config.email]
 * @param {string} [config.password]
 * @param {string} [config.apiKey]
 * @param {string} [config.token]
 * @returns {Object} 规整后的配置
 */
function normalizeConfig(config = {}) {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const authMode = config.authMode || 'password';
  if (!baseUrl) {
    throw weknoraError(400, 'baseUrl is required');
  }
  if (!/^https?:\/\//.test(baseUrl)) {
    throw weknoraError(400, 'baseUrl must start with http:// or https://');
  }
  if (authMode === 'password') {
    if (!config.email || !config.password) {
      throw weknoraError(400, 'email and password are required');
    }
    return { baseUrl, authMode, email: config.email, password: config.password, apiKey: null, token: null };
  }
  if (authMode === 'apikey') {
    if (!config.apiKey) {
      throw weknoraError(400, 'apiKey is required');
    }
    return { baseUrl, authMode, email: config.email || null, password: null, apiKey: config.apiKey, token: null };
  }
  if (authMode === 'token') {
    if (!config.token) {
      throw weknoraError(400, 'token is required');
    }
    return { baseUrl, authMode, email: config.email || null, password: null, apiKey: null, token: config.token };
  }
  throw weknoraError(400, `unsupported authMode: ${authMode}`);
}

/**
 * 密码模式登录, 换取 JWT
 * @param {Object} config - 规整后的配置
 * @returns {Promise<string>} JWT
 */
async function login(config) {
  let res;
  try {
    res = await fetch(`${config.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: config.email, password: config.password }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
  } catch (error) {
    throw weknoraError(502, `login request failed: ${String(error.message || error)}`);
  }
  const text = await res.text().catch(() => '');
  let data = {};
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = {};
  }
  if (!res.ok || !data.success || !data.token) {
    throw weknoraError(res.ok ? 401 : res.status, parseErrorMessage(text) || res.statusText || 'login failed');
  }
  return data.token;
}

/**
 * 取得密码模式下可用的 JWT, 命中缓存则不重新登录
 * @param {Object} config - 规整后的配置
 * @returns {Promise<string>} JWT
 */
async function getLoginToken(config) {
  const fingerprint = `${config.baseUrl}|${config.email}|${config.password}`;
  if (tokenCache.fingerprint === fingerprint && tokenCache.token && tokenCache.expiresAt > Date.now()) {
    return tokenCache.token;
  }
  const token = await login(config);
  tokenCache.token = token;
  tokenCache.fingerprint = fingerprint;
  tokenCache.expiresAt = Date.now() + TOKEN_TTL;
  return token;
}

/**
 * 按认证方式生成鉴权头
 * @param {Object} config - 规整后的配置
 * @returns {Promise<Object>} 请求头
 */
async function authHeaders(config) {
  if (config.authMode === 'apikey') {
    return { 'X-API-Key': config.apiKey };
  }
  if (config.authMode === 'token') {
    return { Authorization: `Bearer ${config.token}` };
  }
  return { Authorization: `Bearer ${await getLoginToken(config)}` };
}

/**
 * 解析上游错误体, 取出可读的错误描述
 * @param {string} text - 响应体文本
 * @returns {string}
 */
function parseErrorMessage(text) {
  if (!text) return '';
  try {
    const body = JSON.parse(text);
    const detail = body.error || body.message || '';
    return typeof detail === 'string' ? detail : JSON.stringify(detail);
  } catch (e) {
    return text.slice(0, 200);
  }
}

/**
 * 向 WeKnora 发起一次请求
 * @param {Object} config - 规整后的配置
 * @param {string} path - 以 / 开头的接口路径
 * @param {Object} [options]
 * @param {string} [options.method] - HTTP 方法
 * @param {Object} [options.body] - JSON 请求体
 * @param {boolean} [options.allowRetry] - 密码模式下 401 时是否允许重新登录重试
 * @returns {Promise<Object|null>} 上游 JSON
 */
async function request(config, path, options = {}) {
  const { method = 'GET', body, allowRetry = true } = options;
  const headers = await authHeaders(config);
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let res;
  try {
    res = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT)
    });
  } catch (error) {
    throw weknoraError(502, `request failed: ${String(error.message || error)}`);
  }

  // 密码模式下登录态可能已过期, 作废缓存后重新登录一次
  if (res.status === 401 && config.authMode === 'password' && allowRetry) {
    tokenCache.fingerprint = '';
    tokenCache.token = '';
    return request(config, path, { method, body, allowRetry: false });
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw weknoraError(res.status, parseErrorMessage(text) || res.statusText);
  }

  const text = await res.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

/**
 * 读取已保存的连接配置
 * @returns {Promise<Object|null>} WeknoraConfig 记录, 未配置时为 null
 */
export async function getConnection() {
  try {
    return await db.weknoraConfig.findUnique({ where: { id: CONFIG_ID } });
  } catch (error) {
    console.error('Failed to get weknoraConfig in database');
    throw error;
  }
}

/**
 * 读取连接配置, 未配置时抛出 400
 * @returns {Promise<Object>} 规整后的配置
 */
async function requireConnection() {
  const saved = await getConnection();
  if (!saved) {
    throw weknoraError(400, 'WeKnora connection is not configured');
  }
  return normalizeConfig(saved);
}

/**
 * 保存连接配置(覆盖式, 只保留当前认证方式需要的凭据)
 * @param {Object} config - 原始配置
 * @returns {Promise<Object>} WeknoraConfig 记录
 */
export async function saveConnection(config) {
  const normalized = normalizeConfig(config);
  try {
    return await db.weknoraConfig.upsert({
      where: { id: CONFIG_ID },
      update: normalized,
      create: { id: CONFIG_ID, ...normalized }
    });
  } catch (error) {
    console.error('Failed to save weknoraConfig in database');
    throw error;
  }
}

/**
 * 清除连接配置与登录态缓存
 * @returns {Promise<void>}
 */
export async function clearConnection() {
  tokenCache.token = '';
  tokenCache.fingerprint = '';
  tokenCache.expiresAt = 0;
  try {
    await db.weknoraConfig.deleteMany({ where: { id: CONFIG_ID } });
  } catch (error) {
    console.error('Failed to delete weknoraConfig in database');
    throw error;
  }
}

/**
 * 用给定配置试连 WeKnora(密码模式会先登录), 失败时抛出带状态码的错误
 * @param {Object} config - 原始配置
 * @returns {Promise<number>} 可见的知识库数量
 */
export async function testConnection(config) {
  const normalized = normalizeConfig(config);
  const res = await request(normalized, '/api/v1/knowledge-bases');
  return (res?.data || []).length;
}

/**
 * 知识库列表
 * @returns {Promise<Object>} 上游响应
 */
export async function listKnowledgeBases() {
  return request(await requireConnection(), '/api/v1/knowledge-bases');
}

/**
 * 某知识库下的文档列表
 * @param {string} kbId - 知识库 ID
 * @param {Object} [pagination]
 * @param {number|string} [pagination.page] - 页码
 * @param {number|string} [pagination.pageSize] - 每页条数
 * @returns {Promise<Object>} 上游响应
 */
export async function listKnowledge(kbId, { page = 1, pageSize = 100 } = {}) {
  const config = await requireConnection();
  const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return request(config, `/api/v1/knowledge-bases/${encodeURIComponent(kbId)}/knowledge?${query}`);
}

/**
 * 某文档的分块列表
 * @param {string} knowledgeId - WeKnora 文档 ID
 * @param {Object} [pagination]
 * @param {number|string} [pagination.page] - 页码
 * @param {number|string} [pagination.pageSize] - 每页条数
 * @returns {Promise<Object>} 上游响应
 */
export async function listChunks(knowledgeId, { page = 1, pageSize = 100 } = {}) {
  const config = await requireConnection();
  const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return request(config, `/api/v1/chunks/${encodeURIComponent(knowledgeId)}?${query}`);
}

/**
 * 更新一个分块, 版本不一致时上游返回 409
 * @param {string} knowledgeId - WeKnora 文档 ID
 * @param {string} chunkId - 分块 ID
 * @param {Object} payload
 * @param {string} payload.content - 新内容
 * @param {number} [payload.expectedRevision] - 期望的 content_revision
 * @returns {Promise<Object|null>} 上游响应
 */
export async function updateChunk(knowledgeId, chunkId, { content, expectedRevision }) {
  const config = await requireConnection();
  const body = { content };
  if (expectedRevision !== undefined && expectedRevision !== null) {
    body.expected_revision = expectedRevision;
  }
  return request(config, `/api/v1/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`, {
    method: 'PUT',
    body
  });
}

/**
 * 删除一个分块
 * @param {string} knowledgeId - WeKnora 文档 ID
 * @param {string} chunkId - 分块 ID
 * @returns {Promise<Object|null>} 上游响应
 */
export async function deleteChunk(knowledgeId, chunkId) {
  const config = await requireConnection();
  return request(config, `/api/v1/chunks/${encodeURIComponent(knowledgeId)}/${encodeURIComponent(chunkId)}`, {
    method: 'DELETE'
  });
}

/**
 * 从 Content-Disposition 解析文件名, 兼容 RFC 5987 与普通引号写法
 * @param {Response} res
 * @returns {string} 解析结果或空串
 */
function parseContentFilename(res) {
  const header = res.headers.get('content-disposition') || '';
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].replace(/^"|"$/g, ''));
    } catch (e) {
      /* fallthrough */
    }
  }
  const plainMatch = header.match(/filename="?([^";]+)"?/i);
  return plainMatch ? plainMatch[1] : '';
}

/**
 * 下载某个 WeKnora 文档的原始文件
 * @param {string} knowledgeId - WeKnora 文档 ID
 * @returns {Promise<{buffer: Buffer, filename: string}>}
 */
export async function downloadKnowledge(knowledgeId) {
  const config = await requireConnection();
  const headers = await authHeaders(config);
  let res;
  try {
    res = await fetch(`${config.baseUrl}/api/v1/knowledge/${encodeURIComponent(knowledgeId)}/download`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT * 4)
    });
  } catch (error) {
    throw weknoraError(502, `download request failed: ${String(error.message || error)}`);
  }
  if (res.status === 401 && config.authMode === 'password') {
    // 登录态过期: 作废缓存后重试一次
    tokenCache.fingerprint = '';
    tokenCache.token = '';
    return downloadKnowledge(knowledgeId);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw weknoraError(res.status, parseErrorMessage(text) || res.statusText);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, filename: parseContentFilename(res) };
}


