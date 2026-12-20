// server/keywords.mjs
// 纯函数：从页面 HTML 里抽关键词。只用 Node 内置模块，无副作用。
//
// 用法：
//   import { extractKeywords } from './keywords.mjs';
//   const kws = extractKeywords(htmlString, { max: 40 }); // → string[]
//
// 默认严格剥掉 <script>/<style>/<svg> 内部内容（按契约）。
// 若页面是 JS 渲染的（正文塞在 <script type="application/json"> 数据块里），
// 可传 { keepJsonData: true }：这类「纯数据块」会被解析，只取字符串值当正文，
// JSON 的键名不会混进关键词。默认关闭。

const CJK = '\\u4e00-\\u9fff';

// 虚词/助词/连词：出现在 n-gram 里一律算垃圾，直接切段
const SPLIT_CHARS = '的了是在和与也都就而及或等这那么吗呢吧啊哦嗯啦呀';

// 弱字：整串都是弱字的 n-gram 没意义
const WEAK_CHARS =
  '的了是在和与也都就而及或等这那么吗呢吧啊哦嗯啦呀' +
  '我你他她它们个上下中内外前后里来去说看做用有为以于对被把让从到' +
  '更很最不没无可能会要还又再才但却并且因所由如若则其之者此该各每' +
  '些位次种类条项篇份家只样什怎哪谁';

// 明确点名要过滤的中文词（含需求里列的那批）
const STOP_WORDS_ZH = new Set([
  '一个', '我们', '他们', '你们', '它们', '自己', '大家', '有人', '什么', '怎么', '哪些', '这些', '那些',
  '这个', '那个', '这里', '那里', '这样', '那样', '这种', '那种', '时候', '时间',
  '可以', '如果', '因为', '所以', '但是', '以及', '其中', '进行', '通过', '使用', '显示', '说明', '数据',
  '来源', '口径', '不是', '就是', '还是', '没有', '已经', '需要', '应该', '可能', '一些', '一下', '一般',
  '目前', '现在', '之后', '之前', '以上', '以下', '左右', '大约', '比如', '例如', '而且', '并且', '或者',
  '虽然', '不过', '然后', '因此', '由于', '对于', '关于', '根据', '按照', '包括', '包含', '出来',
  '起来', '下去', '上来', '进去', '很多', '非常', '比较', '特别', '其它', '其他', '所有', '每个',
  '每次', '各种', '各个', '之一', '之间', '之中', '之内', '之外', '之处', '来看', '来说', '而言', '上看',
  '办法', '方式', '方法', '方面', '情况', '问题', '结果', '内容', '部分', '整体', '相关', '有关',
  '第一', '第二', '第三', '第四', '第五', '第六', '第七', '第八', '第九', '第十', '一次', '二次', '三次',
  '一份', '两份', '三条', '四条', '五条', '六条', '十条', '自动', '手动', '默认',
  '如图', '所示', '如下', '上面', '下面', '左边', '右边', '左侧', '右侧', '上方', '下方', '中间', '底部',
  '顶部', '标题', '副标', '摘要', '小结', '总结', '备注', '注释', '标签', '分类', '类型', '名称',
  '编号', '序号', '数量', '数字', '比例', '百分', '百分比', '单位', '合计', '总计', '平均', '中位', '中位数',
  '调研', '研究', '报告', '笔记', '记录', '清单', '列表', '表格', '图表', '图版', '页面', '网站', '链接',
  '原文', '出处', '引用', '参考', '地址', '网址', '日期', '年份', '月份', '今天', '昨天',
  '今年', '去年', '明年', '本轮', '本机', '本次', '本页', '该页', '此页',
]);

// HTML / JS 常见词 + 英文虚词
const STOP_WORDS_EN = new Set([
  'div', 'span', 'class', 'style', 'script', 'function', 'var', 'const', 'let', 'true', 'false', 'null',
  'undefined', 'http', 'https', 'www', 'com', 'org', 'net', 'html', 'body', 'head', 'meta', 'link', 'img',
  'svg', 'path', 'rect', 'circle', 'line', 'text', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'ul', 'ol',
  'li', 'href', 'src', 'alt', 'title', 'width', 'height', 'viewbox', 'xmlns', 'utf', 'charset', 'doctype',
  'json', 'data', 'type', 'id', 'name', 'value', 'label', 'key', 'item', 'items', 'index', 'page',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'have', 'has', 'had', 'not',
  'but', 'you', 'your', 'our', 'all', 'can', 'will', 'would', 'could', 'should', 'into', 'out', 'about',
  'than', 'then', 'them', 'they', 'their', 'there', 'here', 'which', 'when', 'where', 'what', 'who', 'how',
  'its', 'is', 'as', 'at', 'be', 'by', 'on', 'in', 'to', 'of', 'or', 'an', 'we', 'he', 'she', 'if',
  'do', 'does', 'did', 'been', 'being', 'more', 'most', 'some', 'any', 'each', 'other', 'such', 'only',
  'also', 'very', 'just', 'like', 'over', 'under', 'between', 'per', 'via', 'etc', 'one', 'two', 'three',
]);

const ENTITY_MAP = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0', plusmn: '\u00b1', times: '\u00d7',
  divide: '\u00f7', middot: '\u00b7', bull: '\u2022', hellip: '\u2026', mdash: '\u2014', ndash: '\u2013',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
  rarr: '\u2192', larr: '\u2190', uarr: '\u2191', darr: '\u2193', harr: '\u2194', euro: '\u20ac',
  pound: '\u00a3', yen: '\u00a5', sect: '\u00a7', para: '\u00b6', frac12: '\u00bd', frac14: '\u00bc',
  sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5', infin: '\u221e', ne: '\u2260', le: '\u2264', ge: '\u2265',
};

function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const lower = body.toLowerCase();
    return Object.prototype.hasOwnProperty.call(ENTITY_MAP, lower) ? ENTITY_MAP[lower] : m;
  });
}

function stripTagsAndDecode(s) {
  return decodeEntities(String(s).replace(/<[^>]*>/g, ' '))
    .replace(/[\u00a0\u200b\u200c\u200d\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectJsonStrings(node, out, depth = 0) {
  if (depth > 24 || node == null) return;
  if (typeof node === 'string') { out.push(node); return; }
  if (Array.isArray(node)) { for (const v of node) collectJsonStrings(v, out, depth + 1); return; }
  if (typeof node === 'object') { for (const v of Object.values(node)) collectJsonStrings(v, out, depth + 1); }
}

/**
 * HTML → 纯文本
 * @param {string} html
 * @param {{keepJsonData?: boolean}} [opts]
 */
export function htmlToText(html, { keepJsonData = false } = {}) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');

  const jsonBlocks = [];
  s = s.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (m, attrs, inner) => {
    if (keepJsonData && /type\s*=\s*["']?application\/json/i.test(attrs)) jsonBlocks.push(inner);
    return ' ';
  });
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
  s = s.replace(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi, ' ');
  s = s.replace(/<(noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');

  const parts = [stripTagsAndDecode(s)];
  for (const raw of jsonBlocks) {
    let vals = [];
    try { collectJsonStrings(JSON.parse(raw), vals); } catch { vals = [raw]; }
    for (const v of vals) {
      // 链接、裸域名这类值不是正文，别让它们污染关键词
      if (/^\s*(https?:\/\/|www\.|[\w-]+(\.[\w-]+)+\/)/i.test(v)) continue;
      const t = stripTagsAndDecode(v);
      if (t) parts.push(t);
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

const weakSet = new Set([...WEAK_CHARS]);
const splitRe = new RegExp(`[${SPLIT_CHARS}]`, 'g');

function isWeakGram(gram) {
  for (const ch of gram) if (!weakSet.has(ch)) return false;
  return true;
}

/**
 * 从页面 HTML 抽取关键词
 * @param {string} html 页面 HTML 字符串
 * @param {{max?: number, keepJsonData?: boolean}} [opts]
 * @returns {string[]} 关键词数组（英文小写，中文原样），按频次降序、去重
 */
export function extractKeywords(html, { max = 40, keepJsonData = false } = {}) {
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 40;
  const text = htmlToText(html, { keepJsonData });
  if (!text) return [];

  // ---- 中文 n-gram：2-gram 为主，3/4-gram 少量补充（5-gram 只用来判残片，不输出） ----
  const byLen = { 2: new Map(), 3: new Map(), 4: new Map(), 5: new Map() };
  const segs = [];
  const runs = text.match(new RegExp(`[${CJK}]+`, 'g')) || [];
  for (const run of runs) {
    for (const seg of run.split(splitRe)) if (seg.length >= 2) segs.push(seg);
  }
  const okGram = (g) => !isWeakGram(g) && !STOP_WORDS_ZH.has(g);

  // 第一遍：全量计数
  for (const seg of segs) {
    const n = seg.length;
    for (let L = 2; L <= 5; L++) {
      const m = byLen[L];
      for (let i = 0; i + L <= n; i++) {
        const g = seg.slice(i, i + L);
        if (okGram(g)) m.set(g, (m.get(g) || 0) + 1);
      }
    }
  }

  // 第二遍：数「独立出现」次数——被更长的、站得住的词包住的位置不算数。
  // 只在长词里当零件的短词（动生/用率/器人/越高越）独立比例极低，判为残片淘汰。
  const solid = (L, g) => (byLen[L].get(g) || 0) >= 2;
  const free = { 2: new Map(), 3: new Map(), 4: new Map() };
  for (const seg of segs) {
    const n = seg.length;
    for (let L = 2; L <= 4; L++) {
      const m = free[L];
      for (let i = 0; i + L <= n; i++) {
        const g = seg.slice(i, i + L);
        if (!okGram(g)) continue;
        const left = i - 1 >= 0 && i + L <= n ? seg.slice(i - 1, i + L) : null;
        const right = i + L + 1 <= n ? seg.slice(i, i + L + 1) : null;
        const covered =
          (left !== null && okGram(left) && solid(L + 1, left)) ||
          (right !== null && okGram(right) && solid(L + 1, right));
        if (!covered) m.set(g, (m.get(g) || 0) + 1);
      }
    }
  }

  const counts = new Map();
  // 独立出现比例太低（几乎只在长词里当零件）→ 判为残片，淘汰
  const standsAlone = (f, c) => f / c >= 0.1;
  for (const [g, c] of byLen[2]) {
    if (c < 2) continue;
    if (standsAlone(free[2].get(g) || 0, c)) counts.set(g, c);
  }
  // 长词（3/4-gram）只补少量，避免满屏长串
  const longCap = Math.max(6, Math.floor(limit * 0.4));
  const longList = [];
  for (const L of [3, 4]) {
    for (const [g, c] of byLen[L]) {
      if (c >= 2 && standsAlone(free[L].get(g) || 0, c)) longList.push([g, c]);
    }
  }
  longList.sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1));
  for (const [g, c] of longList.slice(0, longCap)) counts.set(g, c);

  // ---- 英文/数字：单词，长度 ≥3，转小写 ----
  const words = text.match(/[A-Za-z][A-Za-z0-9]*/g) || [];
  const en = new Map();
  for (const w of words) {
    const lower = w.toLowerCase();
    if (lower.length < 3) continue;
    if (STOP_WORDS_EN.has(lower)) continue;
    if (/^\d+$/.test(lower)) continue;
    if (/^(.)\1+$/.test(lower)) continue; // aaa / 111
    en.set(lower, (en.get(lower) || 0) + 1);
  }
  for (const [w, c] of en) if (c >= 2) counts.set(w, c);

  // ---- 排序：频次降序 → 长度降序 → 字典序（保证稳定） ----
  const ranked = [...counts.entries()]
    .filter(([k]) => k.length >= 2 && !/^\d+$/.test(k))
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      if (b[0].length !== a[0].length) return b[0].length - a[0].length;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });

  const out = [];
  const seen = new Set();
  for (const [k] of ranked) {
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(k);
    if (out.length >= limit) break;
  }
  return out;
}

export default extractKeywords;
