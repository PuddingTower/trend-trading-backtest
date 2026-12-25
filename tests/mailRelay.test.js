/** CandleLedgerMailRelay.gs 回归测试：防 GmailApp 非 BMP 代理对乱码 + Outlook 纯色顶栏兜底 + 段落保留 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { test, assert } from './harness.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GS_PATH = path.join(ROOT, 'observatory', 'apps_script', 'CandleLedgerMailRelay.gs');

function loadMailRelaySandbox() {
  const code = fs.readFileSync(GS_PATH, 'utf8');
  const sandbox = {
    Utilities: {
      formatDate: () => '2026-12-25 15:59',
    },
    Session: {
      getScriptTimeZone: () => 'Asia/Shanghai',
      getActiveUser: () => ({ getEmail: () => 'self@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => 'self@example.com' }),
    },
    Logger: { log: () => {} },
    ScriptApp: { getProjectTriggers: () => [], deleteTrigger: () => {}, newTrigger: () => ({ timeBased: () => ({ everyMinutes: () => ({ create: () => {} }) }) }) },
    GmailApp: { getDrafts: () => [], sendEmail: () => {} },
    DriveApp: { searchFiles: () => ({ hasNext: () => false }) },
    DocumentApp: { openById: () => ({ getBody: () => ({ getText: () => '' }) }) },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: GS_PATH });
  return sandbox;
}

const gs = loadMailRelaySandbox();

test('MailRelay：Google Docs 5 行 UZI 正文转 HTML 无代理字符/无 U+FFFD、Outlook 顶栏纯色兜底且保留独立段落', () => {
  const subject = '[CL-AUTO][UZI核心优选] 2026-12-25 601169北京银行 / 601919中远海控';
  const body = [
    '2026-12-25 全A阀门：高压线下·≤30%快进快出 (0%-10%极弱防守，核心5只: 3绿2黄0红)',
    '#1 601169 北京银行 | 🟢 通过 | 视觉B | 触发6.31 / 止损5.97(-2.77%) / 盈亏比6.03:1 | 4.8%最窄箱体+逆势抗跌',
    '#2 601919 中远海控 | 🟢 通过 | 视觉B | 触发18.43 / 止损17.12(-6.60%) / 盈亏比2.73:1 | Q3营收+29.4%+0.64x缩量',
    '毒图踢出：000582 北部湾港 (视觉TOXIC，自13.4深跌周线空头反抽+盈亏比2.12:1垫底)',
    '观测页: https://puddingtower.github.io/trend-trading-backtest/uzi.html',
  ].join('\n');

  const html = gs.renderMarkdownToHtmlEmail_(subject, body, { preserveParagraphs: true });

  const greenMatches = html.match(/&#x1F7E2;/g) || [];
  assert.eq(greenMatches.length, 2, '应将 2 处 🟢 编码为纯 ASCII 实体 &#x1F7E2;');
  assert.ok(!/[\uD800-\uDFFF]/.test(html), '输出 HTML 中严禁残留 UTF-16 代理字符');
  assert.ok(!html.includes('\uFFFD'), '输出 HTML 中严禁出现 U+FFFD 替换字符');
  assert.ok(html.includes('bgcolor="#0F172A"'), '顶栏 <td> 必须包含 bgcolor="#0F172A" 兼容 Outlook');
  assert.ok(html.includes('background-color:#0F172A;'), '顶栏 <td> 样式必须包含 background-color:#0F172A; 兜底');

  const pCount = (html.match(/<p /g) || []).length;
  assert.eq(pCount, 5, '5 行结构化正文应渲染为 5 个独立 <p> 段落');
  assert.ok(!html.includes('抗跌#2'), '不应发生 #1 与 #2 粘连');
  assert.ok(!html.includes('缩量毒图踢出'), '不应发生 #2 与 毒图踢出 粘连');
});

test('MailRelay：sanitizeDocHtml_ 将显式 HTML 内非 BMP Emoji 转为纯 ASCII 实体且零代理字符', () => {
  const rawHtml = '<div><p>状态：🟢 正常 · 发布 🚀</p></div>';
  const out = gs.sanitizeDocHtml_(rawHtml);

  assert.ok(out.includes('&#x1F7E2;'), '🟢 应编码为 &#x1F7E2;');
  assert.ok(out.includes('&#x1F680;'), '🚀 应编码为 &#x1F680;');
  assert.ok(!/[\uD800-\uDFFF]/.test(out), 'sanitizeDocHtml_ 输出中严禁残留代理字符');
  assert.ok(!out.includes('\uFFFD'), 'sanitizeDocHtml_ 输出中严禁出现 U+FFFD');
});

test('MailRelay：主题与纯文本摘要将绿/黄/红灯转换为可读文字并清除非 BMP 代理对', () => {
  const rawSubject = '[CL-AUTO][扩扫挖宝] 2026-12-25 601169北京银行 🟢图A 🚀';
  const rawPlain = '首选：🟢图A / 🟡观察 / 🔴规避 🚀';

  const safeSubject = gs.sanitizeSubjectForGmailApp_(rawSubject);
  const safePlain = gs.sanitizePlainTextForGmailApp_(rawPlain);

  assert.ok(safeSubject.includes('[绿灯]图A'), `主题应将 🟢图A 转为 [绿灯]图A，实际: ${safeSubject}`);
  assert.ok(!/[\uD800-\uDFFF]/.test(safeSubject), '主题严禁残留代理字符');
  assert.ok(!/ {2,}/.test(safeSubject), '主题不应残留连续多余空格');

  assert.ok(safePlain.includes('[绿灯]图A'), '纯文本应将 🟢图A 转为 [绿灯]图A');
  assert.ok(safePlain.includes('[黄灯]观察'), '纯文本应将 🟡 转为 [黄灯]');
  assert.ok(safePlain.includes('[红灯]规避'), '纯文本应将 🔴 转为 [红灯]');
  assert.ok(!/[\uD800-\uDFFF]/.test(safePlain), '纯文本严禁残留代理字符');
});

test('MailRelay：通道 1 默认模式合并普通散文断行，但不粘连 #1 / 毒图踢出 / 观测页 等结构化行', () => {
  const body = [
    '这是一段跨行',
    '被硬折断的说明文本。',
    '#1 601169 北京银行 | 🟢 通过 | 视觉B',
    '#2 601919 中远海控 | 🟡 观察 | 视觉B',
    '毒图踢出：000582 北部湾港 (视觉TOXIC)',
    '观测页: https://puddingtower.github.io/trend-trading-backtest/uzi.html',
  ].join('\n');

  const html = gs.renderMarkdownToHtmlEmail_('[CL-AUTO] 通道1测试', body, { preserveParagraphs: false });

  assert.ok(html.includes('这是一段跨行被硬折断的说明文本。'), '普通散文硬换行仍应智能合并');
  assert.ok(!html.includes('文本。#1'), '散文与 #1 结构化行之间不应粘连');
  assert.ok(!html.includes('视觉B#2'), '#1 与 #2 行之间不应粘连');
  assert.ok(!html.includes('视觉B毒图踢出'), '#2 与 毒图踢出：行之间不应粘连');
  assert.ok(!html.includes('(视觉TOXIC)观测页'), '毒图踢出：与 观测页: 行之间不应粘连');
  assert.eq((html.match(/<p /g) || []).length, 5, '应产生 5 个独立段落（1 段合并散文 + 4 段结构化行）');
  assert.ok(!/[\uD800-\uDFFF]/.test(html), '输出 HTML 严禁残留代理字符');
});
