/**
 * CandleLedgerMailRelay.gs (A0.4 无人值守 100% HTML 自发邮件中继 · 非 BMP 防乱码 & Outlook 兼容版)
 * ==================================================================
 * 定位：
 *   当 Gemini Web Task 在无人值守定时执行中，将待发邮件写入私有 Outbox
 *   文档（CandleLedger_MailOutbox_*）或保存主题含 [CL-AUTO] 的草稿时，
 *   本脚本每 5 分钟静默轮询一次，以当前登录 Google 账号自己发给自己的方式
 *   发出，从而自动命中 Gmail 原生过滤器转发至常用收件箱。
 *
 * 全量 HTML 能力：
 *   1. 若正文为显式 HTML（<!DOCTYPE html>/<html>/<table>/<div> 等），自动
 *      剥离误加的代码围栏与 Google Docs 标签内智能引号后，以富文本 htmlBody
 *      原样精美投递；
 *   2. 若正文为 Markdown 或纯文本，自动渲染为适配新版 Outlook 与 Gmail 的精致
 *      卡片式 HTML 邮件（Google Docs 保留真实段落换行、纯色顶栏兜底防白底白字）；
 *   3. 全量非 BMP Emoji（如 🟢/🟡/🔴/🚀）转为纯 ASCII 数值实体 &#xXXXX;，
 *      主题与纯文本摘要映射为可读标记，规避 GmailApp.sendEmail 代理对乱码。
 *
 * 隐私与安全铁律：
 *   - 仓库代码内严禁硬编码任何外部个人邮箱地址、Token 或持仓数据；
 *   - 收件人永远锁定为 Session.getActiveUser().getEmail()（只发给自己）；
 *   - 严禁读取或触碰公开 GitHub 仓库或 GengguiObservatoryReview_* 文档。
 *
 * 部署步骤（Profile 8 · Google Apps Script）：
 *   1. 打开 Apps Script 项目 `CandleLedgerMailRelay`；
 *   2. 粘贴更新本文件并保存；
 *   3. 保持每 5 分钟 `relaySelfEmails` 触发器运行（首次部署运行一次 `setupTrigger()`）。
 */

const SUBJECT_TAG = '[CL-AUTO]';
const OUTBOX_DOC_PREFIX = 'CandleLedger_MailOutbox_';
const SENT_DOC_PREFIX = '[SENT] ';

function setupTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    if (t.getHandlerFunction() === 'relaySelfEmails') {
      ScriptApp.deleteTrigger(t);
    }
  }
  ScriptApp.newTrigger('relaySelfEmails').timeBased().everyMinutes(5).create();
  Logger.log('CandleLedgerMailRelay trigger installed (every 5 minutes).');
}

function escapeHtml_(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeNonBmpHtmlEntities_(html) {
  return String(html || '')
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, function (pair) {
      const high = pair.charCodeAt(0);
      const low = pair.charCodeAt(1);
      const cp = ((high - 0xD800) << 10) + (low - 0xDC00) + 0x10000;
      return '&#x' + cp.toString(16).toUpperCase() + ';';
    })
    .replace(/[\uD800-\uDFFF]/g, '');
}

function sanitizeSubjectForGmailApp_(subject) {
  return String(subject || '')
    .replace(/\uD83D\uDFE2/g, '[绿灯]')
    .replace(/\uD83D\uDFE1/g, '[黄灯]')
    .replace(/\uD83D\uDD34/g, '[红灯]')
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    .replace(/[\uD800-\uDFFF]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function sanitizePlainTextForGmailApp_(text) {
  return String(text || '')
    .replace(/\uD83D\uDFE2/g, '[绿灯]')
    .replace(/\uD83D\uDFE1/g, '[黄灯]')
    .replace(/\uD83D\uDD34/g, '[红灯]')
    .replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    .replace(/[\uD800-\uDFFF]/g, '');
}

function stripHtmlPrefixAndFence_(rawText) {
  let s = String(rawText || '').trim();
  s = s.replace(/^(?:FORMAT\s*:\s*HTML|HTML\s*:)\s*\r?\n+/i, '').trim();
  const fenceMatch = s.match(/^```(?:html|htm)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (fenceMatch) {
    s = fenceMatch[1].trim();
  }
  return s;
}

function isExplicitHtml_(rawText) {
  const s = stripHtmlPrefixAndFence_(rawText);
  if (!s) return false;
  if (/^(?:<!DOCTYPE\s+html|<html\b|<table\b|<div\b|<section\b|<article\b|<body\b)/i.test(s)) {
    return true;
  }
  if (/^&lt;(?:!DOCTYPE\s+html|html\b|table\b|div\b|body\b)/i.test(s)) {
    return true;
  }
  return /<\/(?:html|body)>/i.test(s);
}

function sanitizeDocHtml_(rawText) {
  let html = stripHtmlPrefixAndFence_(rawText);
  if (
    /^&lt;(?:!DOCTYPE\s+html|html\b|table\b|div\b|section\b|article\b|body\b)/i.test(html) ||
    /&lt;\/(?:html|body|table)&gt;/i.test(html)
  ) {
    html = html
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&');
  }
  // Google Docs 智能排版会把属性引号转成中文弯引号，仅在 <...> 标签内部还原，不影响正文中文引号
  html = html.replace(/<[^>]+>/g, function (tag) {
    return tag
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\u00A0/g, ' ');
  });

  if (!/<html\b|<!doctype\b/i.test(html)) {
    html =
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
      '<body style="margin:0;padding:16px;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',\'Microsoft YaHei\',sans-serif;">' +
      html +
      '</body></html>';
  }
  return encodeNonBmpHtmlEntities_(html);
}

function htmlToPlainText_(html) {
  let txt = String(html || '');
  txt = txt.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  txt = txt.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  txt = txt.replace(/<\/(?:p|div|tr|h[1-6]|li|section|article|blockquote)>/gi, '\n');
  txt = txt.replace(/<br\s*\/?>/gi, '\n');
  txt = txt.replace(/<td[^>]*>/gi, ' | ');
  txt = txt.replace(/<[^>]+>/g, '');
  txt = txt
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  txt = txt.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return txt;
}

function formatInlineHtml_(raw) {
  const linkTokens = [];
  let text = String(raw || '').replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (_m, label, url) {
    const idx = linkTokens.length;
    linkTokens.push(
      '<a href="' +
        escapeHtml_(url) +
        '" style="color:#1D4ED8;text-decoration:underline;font-weight:500;">' +
        escapeHtml_(label) +
        '</a>'
    );
    return '\u0000LINK' + idx + '\u0000';
  });

  text = text.replace(/(https?:\/\/[^\s<>()]+)/g, function (url) {
    const idx = linkTokens.length;
    linkTokens.push(
      '<a href="' +
        escapeHtml_(url) +
        '" style="color:#1D4ED8;text-decoration:underline;word-break:break-all;">' +
        escapeHtml_(url) +
        '</a>'
    );
    return '\u0000LINK' + idx + '\u0000';
  });

  let escaped = escapeHtml_(text);
  escaped = escaped.replace(/\*\*([^*\n]+)\*\*/g, '<strong style="color:#0F172A;font-weight:700;">$1</strong>');
  escaped = escaped.replace(
    /`([^`\n]+)`/g,
    '<code style="background:#F1F5F9;border:1px solid #E2E8F0;border-radius:4px;padding:1px 5px;font-family:Consolas,Monaco,monospace;font-size:13px;color:#0F172A;">$1</code>'
  );
  escaped = escaped
    .replace(/\uD83D\uDD34/g, '<span style="background:#FEE2E2;color:#991B1B;padding:1px 6px;border-radius:4px;font-weight:600;font-size:12px;">&#x1F534;</span>')
    .replace(/\uD83D\uDFE1/g, '<span style="background:#FEF3C7;color:#92400E;padding:1px 6px;border-radius:4px;font-weight:600;font-size:12px;">&#x1F7E1;</span>')
    .replace(/\uD83D\uDFE2/g, '<span style="background:#DCFCE7;color:#166534;padding:1px 6px;border-radius:4px;font-weight:600;font-size:12px;">&#x1F7E2;</span>')
    .replace(/\u2B50\u2B50\u2B50/g, '<span style="background:#FEF3C7;color:#92400E;padding:1px 6px;border-radius:4px;font-weight:700;font-size:12px;">&#x2B50;&#x2B50;&#x2B50;</span>')
    .replace(/\u2B50\u2B50/g, '<span style="background:#EFF6FF;color:#1E40AF;padding:1px 6px;border-radius:4px;font-weight:600;font-size:12px;">&#x2B50;&#x2B50;</span>');

  return escaped.replace(/\u0000LINK(\d+)\u0000/g, function (_m, idxStr) {
    return linkTokens[Number(idxStr)] || '';
  });
}

function isBlockBoundaryLine_(trimmed) {
  if (!trimmed) return true;
  if (/^#{1,6}\s+/.test(trimmed)) return true;
  if (/^【[^】]{1,40}】$/.test(trimmed)) return true;
  if (/^[-*_]{3,}$/.test(trimmed) || /^={3,}$/.test(trimmed)) return true;
  if (/^\|.*\|$/.test(trimmed)) return true;
  if (/^>\s*/.test(trimmed)) return true;
  if (/^(?:[-*•▪▸])\s+/.test(trimmed)) return true;
  if (/^(?:\d{1,2}[.、]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/.test(trimmed)) return true;
  if (/^#\d+\b/.test(trimmed)) return true;
  if (/\s\|\s/.test(trimmed)) return true;
  if (/^[\u4e00-\u9fa5A-Za-z0-9_（）()]{1,12}[：:]\s*\S/.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  return false;
}

function joinSmartWrappedLines_(rawLines) {
  const out = [];
  let buf = '';
  for (let i = 0; i < rawLines.length; i++) {
    const line = String(rawLines[i] || '').replace(/\r$/, '');
    const trimmed = line.trim();
    if (isBlockBoundaryLine_(trimmed)) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push(trimmed);
      continue;
    }
    if (!buf) {
      buf = trimmed;
    } else {
      const prevChar = buf.charAt(buf.length - 1);
      const nextChar = trimmed.charAt(0);
      const needSpace = /[A-Za-z0-9.,;:!?)]/.test(prevChar) && /[A-Za-z0-9(]/.test(nextChar);
      buf += (needSpace ? ' ' : '') + trimmed;
    }
  }
  if (buf) out.push(buf);
  return out;
}

function renderMarkdownTable_(tableLines) {
  const rows = [];
  for (let i = 0; i < tableLines.length; i++) {
    const line = tableLines[i].trim();
    if (/^\|(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map(function (c) {
      return c.trim();
    });
    rows.push(cells);
  }
  if (!rows.length) return '';
  let html =
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" ' +
    'style="border-collapse:collapse;margin:14px 0 18px 0;font-size:13.5px;line-height:1.6;border:1px solid #CBD5E1;border-radius:8px;overflow:hidden;">';
  rows.forEach(function (cells, rIdx) {
    if (rIdx === 0) {
      html += '<tr style="background:#0F172A;color:#F8FAFC;">';
      cells.forEach(function (c) {
        html +=
          '<th align="left" style="padding:10px 12px;font-weight:600;border-bottom:1px solid #334155;">' +
          formatInlineHtml_(c) +
          '</th>';
      });
      html += '</tr>';
    } else {
      const bg = rIdx % 2 === 0 ? '#F8FAFC' : '#FFFFFF';
      html += '<tr style="background:' + bg + ';">';
      cells.forEach(function (c) {
        html +=
          '<td valign="top" style="padding:9px 12px;color:#334155;border-top:1px solid #E2E8F0;">' +
          formatInlineHtml_(c) +
          '</td>';
      });
      html += '</tr>';
    }
  });
  html += '</table>';
  return html;
}

function renderMarkdownToHtmlEmail_(subject, rawText, options) {
  const opts = options || {};
  const rawLines = String(rawText || '').split(/\r?\n/);
  const lines = opts.preserveParagraphs
    ? rawLines.map(function (l) {
        return String(l || '').replace(/\r$/, '').trim();
      })
    : joinSmartWrappedLines_(rawLines);
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i++;
      continue;
    }

    if (/^[-*_]{3,}$/.test(line) || /^={3,}$/.test(line)) {
      blocks.push('<hr style="border:none;border-top:1px solid #E2E8F0;margin:20px 0;">');
      i++;
      continue;
    }

    if (/^\|.*\|$/.test(line)) {
      const tLines = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i])) {
        tLines.push(lines[i]);
        i++;
      }
      blocks.push(renderMarkdownTable_(tLines));
      continue;
    }

    const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const title = formatInlineHtml_(hMatch[2]);
      if (lvl <= 2) {
        blocks.push(
          '<h2 style="margin:22px 0 10px 0;padding:4px 0 4px 12px;border-left:4px solid #2563EB;font-size:18px;line-height:1.45;color:#0F172A;font-weight:700;">' +
            title +
            '</h2>'
        );
      } else {
        blocks.push(
          '<h3 style="margin:16px 0 8px 0;font-size:15.5px;line-height:1.5;color:#1E293B;font-weight:700;">' +
            title +
            '</h3>'
        );
      }
      i++;
      continue;
    }

    if (/^【[^】]{1,40}】$/.test(line)) {
      blocks.push(
        '<h2 style="margin:22px 0 10px 0;padding:4px 0 4px 12px;border-left:4px solid #2563EB;font-size:17px;line-height:1.45;color:#0F172A;font-weight:700;">' +
          formatInlineHtml_(line.replace(/^【|】$/g, '')) +
          '</h2>'
      );
      i++;
      continue;
    }

    if (/^>\s*/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^>\s*/.test(lines[i])) {
        qLines.push(formatInlineHtml_(lines[i].replace(/^>\s*/, '')));
        i++;
      }
      blocks.push(
        '<div style="margin:12px 0;padding:12px 14px;background:#EFF6FF;border-left:4px solid #3B82F6;border-radius:6px;color:#1E3A8A;font-size:14.5px;line-height:1.75;">' +
          qLines.join('<br>') +
          '</div>'
      );
      continue;
    }

    if (/^(?:[-*•▪▸])\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^(?:[-*•▪▸])\s+/.test(lines[i])) {
        items.push(
          '<li style="margin:5px 0;color:#1E293B;">' +
            formatInlineHtml_(lines[i].replace(/^(?:[-*•▪▸])\s+/, '')) +
            '</li>'
        );
        i++;
      }
      blocks.push('<ul style="margin:8px 0 14px 0;padding-left:22px;font-size:15px;line-height:1.78;">' + items.join('') + '</ul>');
      continue;
    }

    if (/^\d{1,2}[.、]\s*/.test(line)) {
      const items = [];
      while (i < lines.length && /^\d{1,2}[.、]\s*/.test(lines[i])) {
        items.push(
          '<li style="margin:6px 0;color:#1E293B;">' +
            formatInlineHtml_(lines[i].replace(/^\d{1,2}[.、]\s*/, '')) +
            '</li>'
        );
        i++;
      }
      blocks.push('<ol style="margin:8px 0 14px 0;padding-left:22px;font-size:15px;line-height:1.78;">' + items.join('') + '</ol>');
      continue;
    }

    blocks.push(
      '<p style="margin:0 0 12px 0;font-size:15px;line-height:1.8;color:#1E293B;">' +
        formatInlineHtml_(line) +
        '</p>'
    );
    i++;
  }

  const nowStr = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || 'Asia/Shanghai', 'yyyy-MM-dd HH:mm');
  const cleanSubject = String(subject || '').replace(/^\[CL-AUTO\]\s*/i, '');

  return encodeNonBmpHtmlEntities_(
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
    '<body style="margin:0;padding:0;background:#F1F5F9;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'PingFang SC\',\'Microsoft YaHei\',sans-serif;">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#F1F5F9;padding:24px 12px;">' +
    '<tr><td align="center">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="max-width:740px;background:#FFFFFF;border-radius:12px;overflow:hidden;border:1px solid #E2E8F0;box-shadow:0 4px 16px rgba(15,23,42,0.06);">' +
    '<tr><td bgcolor="#0F172A" style="background-color:#0F172A;background-image:linear-gradient(135deg,#0F172A 0%,#1E3A8A 100%);padding:22px 26px;color:#FFFFFF;">' +
    '<div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#93C5FD;font-weight:700;margin-bottom:6px;">CandleLedger Auto Relay · HTML Edition</div>' +
    '<div style="font-size:20px;line-height:1.4;font-weight:700;color:#FFFFFF;">' + escapeHtml_(cleanSubject) + '</div>' +
    '<div style="margin-top:8px;font-size:12px;color:#CBD5E1;">投递时间：' + escapeHtml_(nowStr) + ' (CST)</div>' +
    '</td></tr>' +
    '<tr><td style="padding:24px 26px;">' +
    blocks.join('\n') +
    '</td></tr>' +
    '<tr><td style="background:#F8FAFC;border-top:1px solid #E2E8F0;padding:14px 26px;font-size:12px;color:#64748B;">' +
    '由 CandleLedgerMailRelay 自动渲染为 HTML 格式自发投递 · 如需调整订阅方向请编辑云盘 LitLab_Direction_Config' +
    '</td></tr>' +
    '</table>' +
    '</td></tr></table></body></html>'
  );
}

function relaySelfEmails() {
  const selfEmail = (Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || '').trim();
  if (!selfEmail) {
    Logger.log('Cannot resolve active user email; skipping.');
    return;
  }

  let sentCount = 0;

  // 通道 1：扫描收件人为自己且主题含 [CL-AUTO] 的草稿，100% 以富文本 HTML 发出
  const drafts = GmailApp.getDrafts();
  for (const draft of drafts) {
    const msg = draft.getMessage();
    const subject = (msg.getSubject() || '').trim();
    const to = (msg.getTo() || '').toLowerCase();
    if (!subject.includes(SUBJECT_TAG)) continue;
    if (to && !to.includes(selfEmail.toLowerCase())) continue;

    try {
      const plainBody = msg.getPlainBody() || '';
      const rawHtml = msg.getBody() || '';
      const hasRichHtml = /<(?:table|h1|h2|h3|section|article)\b|style\s*=/i.test(rawHtml);
      const htmlBody = encodeNonBmpHtmlEntities_(
        hasRichHtml ? sanitizeDocHtml_(rawHtml) : renderMarkdownToHtmlEmail_(subject, plainBody, { preserveParagraphs: false })
      );
      const safeSubject = sanitizeSubjectForGmailApp_(subject);
      const fallbackText = sanitizePlainTextForGmailApp_(plainBody || htmlToPlainText_(htmlBody) || subject);
      GmailApp.sendEmail(selfEmail, safeSubject, fallbackText, { htmlBody: htmlBody });
      draft.deleteDraft();
      sentCount++;
      Logger.log('[relay-draft] Sent HTML self-email: ' + subject);
    } catch (err) {
      Logger.log('[relay-draft] Failed for "' + subject + '": ' + err);
    }
  }

  // 通道 2：扫描私有 Google Docs 前缀 CandleLedger_MailOutbox_*，100% 以 HTML 发出并改名归档
  const query = "mimeType = 'application/vnd.google-apps.document' and title contains '" + OUTBOX_DOC_PREFIX + "' and trashed = false";
  const files = DriveApp.searchFiles(query);
  while (files.hasNext()) {
    const file = files.next();
    const title = file.getName() || '';
    if (!title.startsWith(OUTBOX_DOC_PREFIX)) continue;

    try {
      const doc = DocumentApp.openById(file.getId());
      const rawText = (doc.getBody().getText() || '').trim();
      if (!rawText) continue;

      let subject = SUBJECT_TAG + ' ' + title.replace(OUTBOX_DOC_PREFIX, '');
      let body = rawText;
      const lines = rawText.split(/\r?\n/);
      if (lines[0] && /^SUBJECT\s*:/i.test(lines[0])) {
        subject = lines[0].replace(/^SUBJECT\s*:/i, '').trim();
        if (!subject.includes(SUBJECT_TAG)) subject = SUBJECT_TAG + ' ' + subject;
        body = lines.slice(1).join('\n').trim();
      }
      if (!body) continue;

      let htmlBody;
      let plainFallback;
      if (isExplicitHtml_(body)) {
        htmlBody = encodeNonBmpHtmlEntities_(sanitizeDocHtml_(body));
        plainFallback = sanitizePlainTextForGmailApp_(htmlToPlainText_(htmlBody) || subject);
      } else {
        htmlBody = encodeNonBmpHtmlEntities_(renderMarkdownToHtmlEmail_(subject, body, { preserveParagraphs: true }));
        plainFallback = sanitizePlainTextForGmailApp_(body);
      }

      const safeSubject = sanitizeSubjectForGmailApp_(subject);
      GmailApp.sendEmail(selfEmail, safeSubject, plainFallback, { htmlBody: htmlBody });
      file.setName(SENT_DOC_PREFIX + title);
      sentCount++;
      Logger.log('[relay-doc] Sent & archived HTML self-email: ' + subject);
    } catch (err) {
      Logger.log('[relay-doc] Failed for "' + title + '": ' + err);
    }
  }

  Logger.log('CandleLedgerMailRelay cycle complete. sent=' + sentCount);
}
