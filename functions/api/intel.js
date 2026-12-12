/* Cloudflare Pages Function：/api/intel
 *
 * 只是入口。逻辑与上游调用全在 _intel-core.mjs 里，那边能用 node 直接 import
 * 做单元测试（tools/test-intel-api.mjs）；Pages Functions 必须是 ESM 导出，
 * 而仓库其它 .js 是 CJS，所以这个文件不做任何计算，只转发。
 *
 * 没有 POST：查询词只从 query string 取，服务端不接受任何自定义上游参数，
 * 免得这个公开接口被人当成通用代理去打别的站。
 */
import { handle } from './_intel-core.mjs';

export function onRequestGet(context) {
  return handle(context.request);
}
