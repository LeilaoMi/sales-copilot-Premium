/* ============================================================
 * 销冠助手 · 情报聚合与临时公司名测试（node tools/test-intel.js）
 *
 * 覆盖两件新事：
 *   1. AI.intelSearch 现在同时走「同源 /api/intel（国内招采）」和
 *      「Tavily（网络搜索）」，任意一路成功都要能拼出联网情报，
 *      另一路失败只记警告，不能抛到调用方把原有生成流程打断。
 *   2. 没建档的临时公司名也要能生成作战简报，并且提示词里带公司名与行业。
 *
 * 无框架零依赖，stub 环境与 tools/test.js 同一套写法。
 * ============================================================ */
const path = require('path');
const root = path.join(__dirname, '..');

let fail = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name);
  if (!cond) fail++;
}
function section(name) { console.log('\n== ' + name + ' =='); }

/* ---------- 公共 stub 环境 ---------- */
global.window = {};
global.document = {
  addEventListener: () => {},
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  createElement: () => ({ style: {}, setAttribute: () => {}, remove: () => {} }),
  body: { appendChild: () => {} }
};
let customers = [];
global.Store = {
  state: { settings: {} },
  save() {},
  get: (t, id) => (t === 'customers' ? customers.find(c => c.id === id) || null : null),
  list: () => [],
  insert: (t, o) => o,
  customerMeta: () => ({ dealCount: 0, openAmount: 0, wonAmount: 0 }),
  fmtDateTime: () => '2026-12-13 04:00', fmtDate: () => '2026-12-13',
  moneyFull: v => String(v), stageOf: () => ({ name: '' }),
  stats: () => ({ rate: 0 }), sum: () => 0, customerName: () => '',
  escapeHtml: s => String(s == null ? '' : s),
  addDays: (d, n) => d, isPersistent: () => true
};
global.navigator = {};
global.location = { protocol: 'https:' };

require(path.join(root, 'js/features/ai.js'));
const AI = global.window.AI;

/* AI 视图要靠 views.js 渲染：临时公司名那块与「存为新客户」按钮的初始显隐
 * 写在模板里，测不到就等于没写（切场景时再由 ui.js 接管）。 */
global.Charts = {};
require(path.join(root, 'js/ui/views.js'));
const V = global.window.Views;

/* ---------- fetch 桩 ---------- */
function jsonRes(body, status) {
  return { ok: (status || 200) < 400, status: status || 200, json: async () => body };
}
let calls = [];
let bodies = [];
function stubFetch(handler) {
  calls = [];
  bodies = [];
  global.fetch = (url, opts) => {
    calls.push(String(url));
    bodies.push(String((opts && opts.body) || ''));
    return handler(String(url), opts || {});
  };
}
const apiPayload = {
  ok: true, q: '迈瑞', at: '2026-12-13T04:00:00.000Z',
  items: [
    { title: '迈瑞彩超采购公告', date: '2026-12-07', region: '广东省', type: '政府采购 · 采购公告', source: 'ggzy', url: 'https://www.ggzy.gov.cn/x.html' },
    { title: '某医院放射科设备维保中标公告', date: '2026-12-05', region: '重庆市', type: '政府采购 · 中标公告', source: 'gd', url: '' }
  ],
  sources: [
    { id: 'ggzy', name: '全国公共资源交易平台', status: 'ok', count: 2, ms: 800 },
    { id: 'gd', name: '广东省公共资源交易平台', status: 'error', count: 0, ms: 900, error: '平台提示访问频率过高（60 秒内请求过多）' }
  ]
};
const tavilyPayload = {
  results: [
    { title: '迈瑞发布新品', url: 'https://example.com/a', content: '迈瑞医疗在 CMEF 发布新品。' },
    { title: '迈瑞彩超采购公告', url: 'https://example.com/b', content: '重复标题，应被去重。' }
  ]
};

(async () => {
  AI.saveCfg({ key: 'sk-test', provider: 'deepseek' });

  /* ========== 1. 两路都通：拼装 + 来源标注 + 去重 ========== */
  section('intelSearch / 两路都通');
  AI.saveTavilyCfg({ key: 'tv-test' });
  stubFetch(u => (u.startsWith('/api/intel') ? Promise.resolve(jsonRes(apiPayload)) : Promise.resolve(jsonRes(tavilyPayload))));
  let r = await AI.intelSearch({ temp: { name: '迈瑞', industry: '医疗器械' } });
  check('招采标题进了 webCtx', r.text.includes('迈瑞彩超采购公告'));
  check('网络搜索标题进了 webCtx', r.text.includes('迈瑞发布新品'));
  check('标注了平台名', r.text.includes('全国公共资源交易平台'));
  check('标注了另一路来源', r.text.includes('网络搜索') || r.text.includes('Tavily'));
  check('重复标题只出现一次', r.text.split('迈瑞彩超采购公告').length === 2);
  check('summary 报出条数', /\d/.test(r.summary) && r.summary.includes('条'));
  check('源内失败转成警告', r.warnings.some(w => /频率过高/.test(w)));
  check('两路都请求了', calls.length === 3 && calls.some(c => c.startsWith('/api/intel')));

  /* ========== 2. 招采接口挂了，Tavily 还能用 ========== */
  section('intelSearch / 招采失败降级');
  stubFetch(u => {
    if (u.startsWith('/api/intel')) return Promise.reject(new Error('Failed to fetch'));
    return Promise.resolve(jsonRes(tavilyPayload));
  });
  r = await AI.intelSearch({ temp: { name: '迈瑞' } });
  check('仍然拿到网络搜索结果', r.text.includes('迈瑞发布新品'));
  check('失败一路写进 warnings', r.warnings.length >= 1 && /招采/.test(r.warnings.join(' ')));
  check('没有把整段情报丢掉', r.text.length > 0);

  /* ========== 3. Tavily 挂了，招采还能用 ========== */
  section('intelSearch / Tavily 失败降级');
  stubFetch(u => {
    if (u.startsWith('/api/intel')) return Promise.resolve(jsonRes(apiPayload));
    return Promise.resolve(jsonRes({ detail: { error: 'bad key' } }, 401));
  });
  r = await AI.intelSearch({ temp: { name: '迈瑞', industry: '医疗器械' } });
  check('招采结果仍然可用', r.text.includes('迈瑞彩超采购公告'));
  check('Tavily 失败被记录', r.warnings.some(w => /Tavily|401|Key/.test(w)));

  /* ========== 4. 两路都失败：返回空串，不抛 ========== */
  section('intelSearch / 全失败不抛');
  stubFetch(() => Promise.reject(new Error('offline')));
  let threw = '';
  try { r = await AI.intelSearch({ temp: { name: '迈瑞', industry: '医疗器械' } }); }
  catch (e) { threw = e.message; }
  check('调用方不被异常打断', threw === '');
  check('webCtx 为空串', r.text === '');
  check('两路的失败都说明了', r.warnings.length >= 2);

  /* ========== 5. 单文件 / 离线：不请求同源接口，也不报错 ========== */
  section('intelSearch / 离线打开');
  AI.saveTavilyCfg({ key: '' });
  global.location = { protocol: 'file:' };
  stubFetch(() => { throw new Error('不该发请求'); });
  r = await AI.intelSearch({ temp: { name: '迈瑞', industry: '医疗器械' } });
  check('离线时一个请求都不发', calls.length === 0);
  check('离线时安静降级', r.text === '' && r.warnings.length === 0);
  global.location = { protocol: 'https:' };
  AI.saveTavilyCfg({ key: 'tv-test' });

  /* ========== 6. 已建档客户：沿用原逻辑，临时公司名不生效 ========== */
  section('intelSearch / 已选客户');
  customers = [{ id: 'c1', name: '恒力精工', industry: '制造业' }];
  stubFetch(u => (u.startsWith('/api/intel')
    ? Promise.resolve(jsonRes({ ok: true, items: [], sources: [{ id: 'ggzy', name: '全国公共资源交易平台', status: 'ok', count: 1, ms: 500 }] }))
    : Promise.resolve(jsonRes(tavilyPayload))));
  r = await AI.intelSearch({ customerId: 'c1', temp: { name: '迈瑞' } });
  const apiCall = calls.find(c => c.startsWith('/api/intel')) || '';
  check('招采检索用客户档案里的公司名', decodeURIComponent(apiCall).includes('恒力精工'));
  check('客户名压过临时公司名', !decodeURIComponent(calls.join(' ')).includes('迈瑞'));
  check('行业取自客户档案', bodies.some(b => decodeURIComponents(b).includes('制造业')));

  /* ========== 7. 提示词：临时公司名六段式 ========== */
  section('buildPrompt / 临时公司名');
  const p = AI.buildPrompt('intel', null, '', '【联网情报】测试', { name: '迈瑞', industry: '医疗器械' });
  check('提示词带公司名', p.includes('迈瑞'));
  check('提示词带行业', p.includes('医疗器械'));
  check('不再说「客户不存在」', !p.includes('客户不存在'));
  const p2 = AI.buildPrompt('intel', 'c1', '', '', null);
  check('已建档客户仍用客户档案', p2.includes('恒力精工') && !p2.includes('【临时'));

  /* ========== 8. 视图：临时公司名与按钮的初始状态 ========== */
  section('AI 视图');
  const hIntel = V.ai({ scenario: 'intel', customerId: '' });
  check('作战简报 + 没选客户：临时公司名可见', hIntel.includes('id="ai-temp-field"') && !/id="ai-temp-field" hidden/.test(hIntel));
  check('临时公司名有行业输入', hIntel.includes('id="ai-temp-industry"'));
  check('存为新客户按钮默认藏起', /data-action="ai-save-customer" hidden/.test(hIntel));
  check('选了客户就藏起临时公司名', /id="ai-temp-field" hidden/.test(V.ai({ scenario: 'intel', customerId: 'c1' })));
  check('其它场景不显示临时公司名', /id="ai-temp-field" hidden/.test(V.ai({ scenario: 'followup', customerId: '' })));

  /* ========== 9. 汇总 ========== */
  console.log('\n' + (fail === 0 ? 'ALL INTEL TESTS PASSED' : 'FAILURES: ' + fail));
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL:', e); process.exit(1); });

function decodeURIComponents(s) {
  try { return decodeURIComponent(String(s)); } catch (e) { return String(s); }
}
