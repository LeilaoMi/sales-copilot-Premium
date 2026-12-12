#!/usr/bin/env node
/* ============================================================
 * 招采平台可达性实测（手动跑，不进 CI）
 *
 *   node tools/probe-intel-sources.mjs [关键词]
 *
 * 为什么要有这个脚本：`/api/intel` 只许接实测可用的接口。
 * 「文档上说有这个接口」不算，得从这台机器上真的打一次，看状态码、
 * 耗时、返回结构，还要看是不是被 WAF 拦了。
 *
 * 2026-12-13 从境外出口（AWS us-west-2）实测的结论：
 *   ggzy    200，1 秒内，JSON，标题按字面匹配        → 接入
 *   gd      200，1 秒内，JSON，关键字模糊匹配，有 429 风控 → 接入（标题过滤 + 缓存）
 *   cebpub  任何 GET 都是 405（阿里云 WAF 前置）      → 不接
 *   ccgp    403                                      → 不接
 *   gdgpo   连不通（境外出口超时）                     → 不接
 * 从 Cloudflare 边缘出口的实测没做（本机发不出 CF 的请求），
 * 这条边界写进了 PR 说明。
 * ============================================================ */
import { normalizeQuery } from '../functions/api/_intel-core.mjs';

const q = normalizeQuery(process.argv[2] || '迈瑞');
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const TIMEOUT = 12000;

function header(s) { console.log('\n=== ' + s + ' ==='); }

async function hit(name, url, init, parse) {
  const started = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    const res = await fetch(url, Object.assign({ signal: ctl.signal }, init || {}, { headers: Object.assign({ 'user-agent': UA }, (init && init.headers) || {}) }));
    const body = await res.text();
    const ms = Date.now() - started;
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { /* 不是 JSON 就是 HTML，留着下面展示 */ }
    const out = parse ? parse(parsed, body, res) : { note: '(未解析)' };
    console.log('HTTP ' + res.status + '  ' + ms + 'ms  ' + body.length + ' bytes  ' + out.verdict);
    if (out.note) console.log('  ' + out.note);
    if (out.sample) out.sample.forEach(s => console.log('  · ' + s));
  } catch (e) {
    console.log('FAILED  ' + (Date.now() - started) + 'ms  ' + (e && e.name === 'AbortError' ? '超过 ' + TIMEOUT / 1000 + ' 秒没有响应' : (e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
}

const enc = encodeURIComponent(q);

header('全国公共资源交易平台 www.ggzy.gov.cn');
await hit('ggzy', 'https://www.ggzy.gov.cn/information/pubTradingInfo/getTradList', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: 'FINDTXT=' + enc + '&DEAL_TIME=04&PAGENUMBER=1&isShowAll=1'
}, (j, body) => {
  if (!j) return { verdict: '返回的不是 JSON', note: body.slice(0, 120) };
  const rows = (j.data && j.data.records) || [];
  return {
    verdict: 'code=' + j.code + '  total=' + ((j.data && j.data.total) || 0) + '  本页 ' + rows.length + ' 条',
    sample: rows.slice(0, 3).map(r => r.publishTime + ' ' + r.provinceText + ' ' + r.informationTypeText + ' | ' + String(r.title).slice(0, 40))
  };
});

header('广东省公共资源交易平台 ygp.gdzwfw.gov.cn');
await hit('gd', 'https://ygp.gdzwfw.gov.cn/ggzy-portal/search/v2/items', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ keyword: q, pageNo: 1, pageSize: 10 })
}, (j, body) => {
  if (!j) return { verdict: '返回的不是 JSON', note: body.slice(0, 120) };
  const rows = (j.data && j.data.pageData) || [];
  const titled = rows.filter(r => String(r.noticeTitle || '').includes(q)).length;
  return {
    verdict: 'errcode=' + j.errcode + '  total=' + ((j.data && j.data.total) || 0) + '  标题含检索词 ' + titled + '/' + rows.length,
    note: j.errcode === 429 ? '（风控生效：60 秒内请求过多）' : '',
    sample: rows.slice(0, 3).map(r => r.publishDate + ' ' + r.regionName + ' | ' + String(r.noticeTitle).slice(0, 40))
  };
});

header('中国招标投标公共服务平台（实测会被 WAF 拦）');
await hit('cebpubservice', 'https://www.cebpubservice.com/', { method: 'GET' }, (_j, body, res) => ({
  verdict: res.status === 405 ? '405（Tengine/阿里云 WAF 前置，GET 一律拒绝）' : '非预期状态',
  note: body.replace(/<\/?[a-zA-Z][^<>]{0,80}>/g, ' ').replace(/\s+/g, ' ').slice(0, 80)
}));

header('中国政府采购网（实测 403）');
await hit('ccgp', 'https://www.ccgp.gov.cn/', { method: 'GET' }, (_j, _body, res) => ({
  verdict: res.status === 403 ? '403（WAF 拒绝境外出口）' : '非预期状态'
}));

header('广东省政府采购智慧云平台（实测连不通）');
await hit('gdgpo', 'https://gdgpo.czt.gd.gov.cn/', { method: 'GET' }, (_j, _body, res) => ({
  verdict: 'HTTP ' + res.status
}));

console.log('\n结论：只接 ggzy 与 gd；其余三家一个都不接（详见文件头注释与 PR 说明）。');
