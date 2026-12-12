/* ============================================================
 * 招采情报聚合（/api/intel 的全部逻辑）
 *
 * 为什么放在服务端：全国公共资源交易平台与广东省公共资源交易平台都不给
 * 跨域头，浏览器直接 fetch 必被拦，报的还是一句 Failed to fetch。
 * 所以由 Pages Function 代理这两个公开查询接口，前端只认同源 /api/intel。
 *
 * 为什么是这两个、只有这两个（2026-12-13 现场实测，见 tools/probe-intel-sources.mjs）：
 *   · 全国公共资源交易平台 www.ggzy.gov.cn  POST /information/pubTradingInfo/getTradList
 *     返回 200、1 秒内、JSON 结构稳定，标题按字面匹配（查「迈瑞」20 条标题全中）。
 *   · 广东省公共资源交易平台 ygp.gdzwfw.gov.cn  POST /ggzy-portal/search/v2/items
 *     返回 200、JSON 稳定；但关键字是模糊匹配（查「迈瑞」会带出「瑞龙路」），
 *     所以下面按标题过滤一遍，并把过滤掉的条数如实回报。
 *     另外它有风控：短时间连续请求会返回 errcode 429「访问频率过高，请60秒后重试」，
 *     所以结果做 5 分钟内存缓存，避免用户连点「生成」把上游打爆。
 *   · 中国招标投标公共服务平台（cebpubservice.com / ctbpsp.com）所有 GET 都是
 *     405（阿里云 WAF 前置），中国政府采购网 ccgp.gov.cn 直接 403，广东省政府采购
 *     智慧云平台（gdgpo）从境外连不通 —— 都实测过，没有一个接进来。
 *
 * 数据只做搬运和归一，不做判断：标题里的推测留给模型，模型那层已经被要求
 * 标「待核实」。这里唯一动过的是「标题必须含检索词」和「丢掉明显错误的日期」。
 * ============================================================ */

const MAX_Q = 40;
const MAX_ITEMS = 20;
const DEFAULT_TIMEOUT_MS = 7000;
const MEMO_TTL_MS = 5 * 60 * 1000;
const MEMO_MAX = 20;
/* 上游偶有 2077、2099 这类明显写错的发布日期，留在简报里只会误导销售 */
const FUTURE_LIMIT_MS = 365 * 86400000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const GGZY = {
  id: 'ggzy',
  name: '全国公共资源交易平台',
  endpoint: 'https://www.ggzy.gov.cn/information/pubTradingInfo/getTradList',
  site: 'https://www.ggzy.gov.cn',
  load: loadGgzy
};
const GD = {
  id: 'gd',
  name: '广东省公共资源交易平台',
  endpoint: 'https://ygp.gdzwfw.gov.cn/ggzy-portal/search/v2/items',
  site: 'https://ygp.gdzwfw.gov.cn',
  load: loadGd
};
const SOURCES = [GGZY, GD];

/* ---------- 工具 ---------- */
/* 只剥真正的标签形状（字母开头、80 字以内），不拿 <[^>]*> 配整段文本：
 * 后者在超长无闭合的串上会回溯，Sonar 也会报 S8786。 */
function stripTags(s) {
  return s.indexOf('<') === -1 ? s : s.replace(/<\/?[a-zA-Z][^<>]{0,80}>/g, '');
}
function text(s, max) {
  const plain = stripTags(String(s == null ? '' : s));
  let out = '';
  for (const ch of plain) {
    const code = ch.codePointAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}
function norm(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase();
}
export function normalizeQuery(raw) {
  return text(raw, 1000);
}
function isoDay(v) {
  const s = String(v == null ? '' : v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = /^(\d{4})(\d{2})(\d{2})(\d{4,6})?$/.exec(s);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  return '';
}
function tooFarFuture(day, at) {
  if (!day) return false;
  const ts = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(ts) && ts > at + FUTURE_LIMIT_MS;
}
function safeUrl(u) {
  const s = String(u == null ? '' : u).trim();
  return /^https?:\/\//i.test(s) ? s.slice(0, 500) : '';
}
/* 先验原始链接，再决定是否拼站点：绝对地址原样用，`/path` 拼到平台上，
 * `//host/path` 补协议；`javascript:` 之类的脏值一律清空。
 * 直接 GGZY.site + raw 会把 javascript:alert(1) 拼成
 * 「https://www.ggzy.gov.cnjavascript:alert(1)」这种仍然通过 http 前缀检查的假地址，
 * 也会把上游给的绝对地址拼坏。 */
function siteUrl(site, raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return safeUrl(s);
  if (s.slice(0, 2) === '//') return safeUrl(`https:${s}`);
  if (s.charAt(0) === '/') return safeUrl(site + s);
  return '';
}
/* 只留标题里真的含检索词的条目。两家平台都是标题检索：全国平台按字面匹配，
 * 广东平台按字模糊匹配，不过滤的话一条「瑞龙路」也能混进「迈瑞」的简报。 */
function relevant(title, q) {
  return norm(title).includes(norm(q));
}
async function readJson(res, who) {
  try { return await res.json(); }
  catch (e) {
    /* 响应头到了、正文读超时：中止错误要原样抛给 runSource，才会标成 timeout，
     * 而不是一句「返回的不是 JSON」把真正的原因盖掉。 */
    if (e && e.name === 'AbortError') throw e;
    throw new Error(who + '返回的不是 JSON');
  }
}
function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}

/* ---------- 全国公共资源交易平台 ---------- */
/* 参数取自该站自己的查询页：FINDTXT 关键字、DEAL_TIME 04 = 近一月、
 * PAGENUMBER 页码、isShowAll=1 全量。DEAL_CLASSIFY 不传 = 不限业务类型。 */
async function loadGgzy(q, ctx) {
  const body = new URLSearchParams({
    FINDTXT: q,
    DEAL_TIME: '04',
    PAGENUMBER: '1',
    isShowAll: '1'
  });
  const res = await ctx.fetchFn(GGZY.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': UA },
    body: body.toString(),
    signal: ctx.signal
  });
  if (!res.ok) throw new Error('全国平台返回 HTTP ' + res.status);
  const j = await readJson(res, '全国平台');
  if (j.code === 829) throw new Error('全国平台要求输入验证码（查询太频繁），稍后再试');
  if (j.code === 800) throw new Error('全国平台提示操作过于频繁，稍后再试');
  if (j.code === 804) throw new Error('全国平台要求细化查询条件后重试');
  if (j.code !== 200) throw new Error('全国平台返回码 ' + j.code + (j.message ? '：' + j.message : ''));
  return pick((j.data && j.data.records) || [], q, ctx, r => ({
    title: text(r.title, 200),
    url: siteUrl(GGZY.site, r.url),
    date: isoDay(r.publishTime),
    region: text(r.provinceText || r.cityText, 40),
    type: [text(r.businessTypeText, 20), text(r.informationTypeText, 20)].filter(Boolean).join(' · ')
  }));
}

/* ---------- 广东省公共资源交易平台 ---------- */
/* 参数取自该站前端 bundle（api-4e1c5f03.js 的 getJyggList → search/v2/items）。
 * 只传 keyword + 分页：多加 projectType 之类的空字段会被判「缺少类型参数」。 */
async function loadGd(q, ctx) {
  const res = await ctx.fetchFn(GD.endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': UA },
    body: JSON.stringify({ keyword: q, pageNo: 1, pageSize: 10 }),
    signal: ctx.signal
  });
  if (!res.ok) throw new Error('广东平台返回 HTTP ' + res.status);
  const j = await readJson(res, '广东平台');
  if (j.errcode === 429) throw new Error('广东平台提示访问频率过高（60 秒内请求过多），稍后再试');
  if (j.errcode !== 0) throw new Error('广东平台返回码 ' + j.errcode + (j.errmsg ? '：' + j.errmsg : ''));
  return pick((j.data && j.data.pageData) || [], q, ctx, r => ({
    title: text(r.noticeTitle, 200),
    /* 列表接口不给详情链接（linkUrl 实测恒为 null），与其拼一个没验证过的路由，
     * 不如留空，前端只标平台名，销售自己在平台里按标题搜。 */
    url: siteUrl(GD.site, r.linkUrl),
    date: isoDay(r.publishDate),
    region: text(r.regionName || r.siteName, 40),
    type: [text(r.noticeSecondTypeDesc, 20), text(r.datasetName || r.noticeTypeDesc, 20)].filter(Boolean).join(' · ')
  }));
}

/* 两家平台返回结构不同，归一成同一个形状，顺手做三件事：
 * 丢掉空标题、只留标题含检索词的、丢掉明显写错的未来日期。 */
function pick(rows, q, ctx, map) {
  const items = [];
  rows.forEach(r => {
    const it = map(r);
    if (!it.title || !relevant(it.title, q) || tooFarFuture(it.date, ctx.now())) return;
    items.push(it);
  });
  return { items: items, filtered: rows.length - items.length };
}

/* ---------- 单源执行：失败只影响自己 ---------- */
async function runSource(src, q, d) {
  const started = d.now();
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl && d.timeoutMs > 0 ? setTimeout(() => ctl.abort(), d.timeoutMs) : null;
  try {
    const out = await src.load(q, { fetchFn: d.fetchFn, signal: ctl ? ctl.signal : undefined, now: d.now });
    out.items.forEach(it => { it.source = src.id; });
    return { id: src.id, name: src.name, status: 'ok', count: out.items.length, filtered: out.filtered, ms: d.now() - started, items: out.items };
  } catch (e) {
    const timeout = !!(e && e.name === 'AbortError');
    return {
      id: src.id, name: src.name,
      status: timeout ? 'timeout' : 'error',
      count: 0, filtered: 0, ms: d.now() - started,
      error: timeout ? '超过 ' + (d.timeoutMs / 1000).toFixed(1) + ' 秒没有响应' : String((e && e.message) || e || '未知错误')
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ---------- 合并：跨源去重、按日期倒序、限量 ---------- */
function mergeItems(runs) {
  const map = new Map();
  runs.forEach(r => r.items.forEach(it => {
    const key = norm(it.title) + '|' + it.date;
    const prev = map.get(key);
    if (!prev) map.set(key, it);
    else if (!prev.url && it.url) map.set(key, it);   // 同一条公告，优先留带详情链接的
  }));
  return Array.from(map.values())
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
    .slice(0, MAX_ITEMS);
}

/* ---------- 缓存 ----------
 * 只缓存成功结果，5 分钟。广东平台 60 秒内连续请求就 429，
 * 用户连点几次「生成」不该把上游打爆；换查询词会重新打。 */
const DEFAULT_MEMO = new Map();
function memoGet(q, memo, at) {
  const key = norm(q);
  const hit = memo.get(key);
  if (!hit) return null;
  if (hit.exp <= at) { memo.delete(key); return null; }
  return hit.payload;
}
function memoSet(q, payload, memo, at) {
  const key = norm(q);
  if (!memo.has(key) && memo.size >= MEMO_MAX) {
    const oldest = memo.keys().next();
    if (!oldest.done) memo.delete(oldest.value);
  }
  memo.set(key, { exp: at + MEMO_TTL_MS, payload: payload });
}

/* ---------- 入口 ---------- */
export async function handle(request, options) {
  const d = Object.assign({
    fetchFn: (...args) => fetch(...args),
    now: Date.now,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    memo: DEFAULT_MEMO
  }, options || {});

  const raw = new URL(request.url).searchParams.get('q');
  if (raw != null && raw.trim().length > MAX_Q) return json({ ok: false, error: '查询词最多 ' + MAX_Q + ' 个字' }, 400);
  const q = normalizeQuery(raw);
  if (!q) return json({ ok: false, error: '缺少查询词 q' }, 400);

  const cached = memoGet(q, d.memo, d.now());
  if (cached) return json(Object.assign({}, cached, { cached: true }), 200);

  const runs = await Promise.all(SOURCES.map(src => runSource(src, q, d)));
  const sources = runs.map(r => ({ id: r.id, name: r.name, status: r.status, count: r.count, filtered: r.filtered, ms: r.ms, error: r.error }));
  const okRuns = runs.filter(r => r.status === 'ok');
  if (!okRuns.length) {
    return json({ ok: false, q: q, error: '两家招采平台都没连上，稍后再试', sources: sources }, 502);
  }

  const payload = { ok: true, q: q, at: new Date(d.now()).toISOString(), items: mergeItems(okRuns), sources: sources };
  memoSet(q, payload, d.memo, d.now());
  return json(payload, 200);
}
