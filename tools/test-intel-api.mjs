/* ============================================================
 * 销冠助手 · 招采情报聚合测试（node tools/test-intel-api.mjs）
 *
 * 被测对象是 functions/api/_intel-core.mjs：Cloudflare Pages Function
 * `/api/intel` 的全部逻辑都在这里，入口 functions/api/intel.js 只是一行转发。
 * 逻辑放在 .mjs 里是为了能在 node 里直接 import：Pages Functions 必须用
 * ESM 导出，而仓库其它 .js 是 CJS，node --check 会把 export 当语法错误。
 *
 * 全部断言都对着「上游返回什么 → 我们给出什么」来做，不发真实网络请求。
 * 真实可达性由 tools/probe-intel-sources.mjs 现场实测。
 * ============================================================ */
import { handle, normalizeQuery } from '../functions/api/_intel-core.mjs';

let fail = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) fail++;
}
function section(name) { console.log('\n== ' + name + ' =='); }

const GGZY_URL = 'https://www.ggzy.gov.cn/information/pubTradingInfo/getTradList';
const GD_URL = 'https://ygp.gdzwfw.gov.cn/ggzy-portal/search/v2/items';

function jsonRes(body, status) {
  return {
    ok: (status || 200) >= 200 && (status || 200) < 300,
    status: status || 200,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

/* 上游响应样本：字段名与 2026-12-13 实测返回一致 */
function ggzyBody() {
  return {
    code: 200, message: 'success',
    data: {
      total: 2,
      records: [
        { title: '深圳市人民医院迈瑞彩超采购公告', publishTime: '2026-12-07', provinceText: '广东省', cityText: null, businessTypeText: '政府采购', informationTypeText: '采购/资审公告', url: '/information/deal/html/a/440000/0201/20261207/aaa.html' },
        { title: '某地设备采购（与关键词无关）', publishTime: '2026-12-06', provinceText: '重庆市', cityText: null, businessTypeText: '政府采购', informationTypeText: '中标公告', url: '/information/deal/html/a/500000/0202/20261206/bbb.html' }
      ]
    }
  };
}
function gdBody() {
  return {
    errcode: 0, errmsg: 'ok',
    data: {
      total: 3, pageNo: 1, pageSize: 10,
      pageData: [
        { noticeTitle: '迈瑞彩超维保采购项目', publishDate: '20261211175000', regionName: '东莞市', siteName: '东莞市', noticeSecondTypeDesc: '政府采购', datasetName: '采购公告', linkUrl: null },
        { noticeTitle: '院区绿化改造工程', publishDate: '20261210144649', regionName: '梅州市', siteName: '梅州市', noticeSecondTypeDesc: '工程建设', datasetName: '招标公告', linkUrl: null },
        { noticeTitle: '彩超设备采购（标题不含全部检索词）', publishDate: '20261209120000', regionName: '深圳市', siteName: '深圳市', noticeSecondTypeDesc: '政府采购', datasetName: '采购公告', linkUrl: null }
      ]
    }
  };
}

function rf(q) { return new Request('https://sales.example.com/api/intel?q=' + encodeURIComponent(q)); }
const now = () => Date.parse('2026-12-13T04:00:00Z');

/* 每次调用一个新的内存 memo，避免用例之间互相污染 */
function deps(fetchFn, extra) {
  return Object.assign({ fetchFn, now, timeoutMs: 200, memo: new Map() }, extra || {});
}

(async () => {
  /* ========== 0. 查询词边界 ========== */
  section('查询词');
  check('去空白', normalizeQuery('  迈瑞  ') === '迈瑞');
  check('控制字符换成空格', normalizeQuery('迈\u0000瑞') === '迈 瑞');

  let resp = await handle(new Request('https://sales.example.com/api/intel'), deps(async () => jsonRes({})));
  let body = await resp.json();
  check('缺 q → 400', resp.status === 400 && body.ok === false);

  resp = await handle(rf('x'.repeat(41)), deps(async () => jsonRes({})));
  check('超长 q → 400', resp.status === 400);

  /* ========== 1. 两家都通 ========== */
  section('两家都通');
  const fetchOk = async (url) => (String(url) === GGZY_URL ? jsonRes(ggzyBody()) : jsonRes(gdBody()));
  resp = await handle(rf('迈瑞'), deps(fetchOk));
  body = await resp.json();
  check('HTTP 200 且 ok', resp.status === 200 && body.ok === true);
  check('两家状态都是 ok', body.sources.length === 2 && body.sources.every(s => s.status === 'ok'));
  check('只保留标题含检索词的条目', body.items.length === 2 && body.items.every(i => i.title.includes('迈瑞')));
  check('全国平台条目带绝对链接', body.items.some(i => i.source === 'ggzy' && /^https:\/\/www\.ggzy\.gov\.cn\/information\//.test(i.url)));
  check('广东平台没有 deep link 时 url 留空', body.items.some(i => i.source === 'gd' && i.url === ''));
  check('日期统一成 YYYY-MM-DD', body.items.every(i => /^2026-12-\d{2}$/.test(i.date)));
  check('按日期倒序', body.items[0].date >= body.items[body.items.length - 1].date);
  check('类型带业务与公告类型', body.items.some(i => /政府采购/.test(i.type) && /采购/.test(i.type)));
  check('过滤条数如实回报', body.sources.find(s => s.id === 'ggzy').filtered === 1 && body.sources.find(s => s.id === 'gd').filtered === 2);

  /* ========== 2. 单边失败 / 状态码可辨认 ========== */
  section('错误隔离');
  const ggzyCaptcha = async (url) => (String(url) === GGZY_URL
    ? jsonRes({ code: 829, message: '验证码', captchaToken: 't' })
    : jsonRes(gdBody()));
  resp = await handle(rf('迈瑞'), deps(ggzyCaptcha));
  body = await resp.json();
  check('验证码被识别成明确错误', body.ok === true && body.sources.find(s => s.id === 'ggzy').status === 'error'
    && /验证码/.test(body.sources.find(s => s.id === 'ggzy').error));
  check('另一家结果照样返回', body.items.length >= 1 && body.items.every(i => i.source === 'gd'));

  const gdRate = async (url) => (String(url) === GGZY_URL
    ? jsonRes(ggzyBody())
    : jsonRes({ errcode: 429, errmsg: '访问频率过高，请60秒后重试' }));
  resp = await handle(rf('迈瑞'), deps(gdRate));
  body = await resp.json();
  check('广东限流单独说明', body.ok === true && /频率/.test(body.sources.find(s => s.id === 'gd').error));

  const http500 = async (url) => (String(url) === GGZY_URL ? jsonRes({}, 500) : jsonRes(gdBody()));
  resp = await handle(rf('迈瑞'), deps(http500));
  body = await resp.json();
  check('HTTP 500 记成 error 而不是空结果', body.sources.find(s => s.id === 'ggzy').status === 'error');

  /* ========== 3. 全失败 ========== */
  section('全失败');
  resp = await handle(rf('迈瑞'), deps(async () => { throw new Error('connect timeout'); }));
  body = await resp.json();
  check('全失败 → 502 且 ok:false', resp.status === 502 && body.ok === false);
  check('两家错误都在响应里', body.sources.length === 2 && body.sources.every(s => s.status === 'error'));

  /* ========== 4. 超时 ========== */
  section('超时');
  const hang = (url, opts) => new Promise((resolve, reject) => {
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      });
    }
  });
  resp = await handle(rf('迈瑞'), deps(hang, { timeoutMs: 40 }));
  body = await resp.json();
  check('挂住的上游被标成 timeout', body.sources.every(s => s.status === 'timeout'));
  check('超时也返回 502 而不是卡死', resp.status === 502);

  /* ========== 5. 缓存：同一查询不重复打上游 ========== */
  section('缓存');
  let hits = 0;
  const counting = async (url) => { hits++; return String(url) === GGZY_URL ? jsonRes(ggzyBody()) : jsonRes(gdBody()); };
  const memo = new Map();
  await handle(rf('迈瑞'), deps(counting, { memo }));
  await handle(rf('迈瑞'), deps(counting, { memo }));
  check('同一查询第二次命中缓存', hits === 2);
  await handle(rf('迈瑞医疗'), deps(counting, { memo }));
  check('换查询词重新打上游', hits === 4);
  const memo2 = new Map();
  let failHits = 0;
  await handle(rf('迈瑞'), deps(async () => { failHits++; throw new Error('x'); }, { memo: memo2 }));
  await handle(rf('迈瑞'), deps(async () => { failHits++; throw new Error('x'); }, { memo: memo2 }));
  check('失败结果不进缓存', failHits === 4);

  /* ========== 6. 脏数据 ========== */
  section('脏数据处理');
  const dirty = async (url) => (String(url) === GGZY_URL
    ? jsonRes({ code: 200, data: { total: 4, records: [
      { title: '<b>迈瑞</b>采购<script>alert(1)</script>', publishTime: '2026-12-02', provinceText: '浙江省', url: 'javascript:alert(1)' },
      { title: '迈瑞超远期公告', publishTime: '2099-01-01', provinceText: '浙江省', url: '/information/deal/html/x.html' },
      { title: '迈瑞正常公告', publishTime: '2026-12-01', provinceText: '浙江省', url: '/information/deal/html/y.html' },
      { title: '', publishTime: '2026-12-01', provinceText: '浙江省', url: '/information/deal/html/z.html' }
    ] } })
    : jsonRes({ errcode: 0, data: { pageData: [] } }));
  resp = await handle(rf('迈瑞'), deps(dirty));
  body = await resp.json();
  check('标签被剥掉', body.items.some(i => i.title === '迈瑞采购alert(1)'));
  check('未来一年以上的日期被丢弃', !body.items.some(i => /^20(77|99)/.test(i.date)));
  /* 这一条以前会误过：javascript:alert(1) 被拼成「https://www.ggzy.gov.cnjavascript:alert(1)」，
   * 前缀检查照样通过。现在先验原始协议，脏链接就应该是空串。 */
  const dirtyItem = body.items.find(i => i.title === '迈瑞采购alert(1)');
  check('javascript: 链接被清空', !!dirtyItem && dirtyItem.url === '');
  check('非 http 链接被清空', body.items.every(i => i.url === '' || /^https?:\/\//.test(i.url)));
  check('相对详情路径仍拼到平台', body.items.some(i => i.url === 'https://www.ggzy.gov.cn/information/deal/html/y.html'));
  check('空标题被丢弃', body.items.every(i => i.title));

  /* ========== 7. 去重 ========== */
  section('跨源去重');
  const dup = async (url) => (String(url) === GGZY_URL
    ? jsonRes({ code: 200, data: { records: [{ title: '迈瑞彩超采购项目', publishTime: '2026-12-07', provinceText: '广东省', url: '/information/deal/html/a.html' }] } })
    : jsonRes({ errcode: 0, data: { pageData: [{ noticeTitle: '迈瑞彩超采购项目', publishDate: '20261207120000', regionName: '东莞市' }] } }));
  resp = await handle(rf('迈瑞'), deps(dup));
  body = await resp.json();
  check('同标题同日期只留一条', body.items.length === 1);
  check('保留带链接的那条', body.items[0].url.includes('ggzy.gov.cn'));

  /* ========== 8. 汇总 ========== */
  console.log('\n' + (fail === 0 ? 'ALL INTEL API TESTS PASSED' : 'FAILURES: ' + fail));
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL:', e); process.exit(1); });
