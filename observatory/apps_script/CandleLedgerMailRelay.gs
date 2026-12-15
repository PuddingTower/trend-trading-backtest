/**
 * CandleLedgerMailRelay.gs (A0.2 无人值守自发邮件兜底中继)
 * ==========================================================
 * 定位：
 *   当 Gemini Web Task 在无人值守定时执行中，如果原生 Gmail 工具只允许
 *   保存草稿（Draft）或写入私有 Outbox 文档（CandleLedger_MailOutbox_*）
 *   而无法直接点击“发送”，本脚本每 5 分钟静默轮询一次，将它们以当前登录
 *   Google 账号自己发给自己的方式发出，从而自动命中 Gmail 原生过滤器
 *   (from:self to:self -> 转发至你的常用收件箱)。
 *
 * 隐私与安全铁律：
 *   - 仓库代码内严禁硬编码任何外部个人邮箱地址、Token 或持仓数据；
 *   - 收件人永远锁定为 Session.getActiveUser().getEmail()（只发给自己）；
 *   - 严禁读取或触碰公开 GitHub 仓库或 GengguiObservatoryReview_* 文档。
 *
 * 部署步骤（Profile 8 · Google Apps Script）：
 *   1. 新建独立 Apps Script 项目 `CandleLedgerMailRelay`；
 *   2. 粘贴本文件，手动运行一次 `setupTrigger()` 完成 Gmail/Drive 授权；
 *   3. 每 5 分钟自动巡检一次，零人工干预。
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

function relaySelfEmails() {
  const selfEmail = (Session.getActiveUser().getEmail() || Session.getEffectiveUser().getEmail() || '').trim();
  if (!selfEmail) {
    Logger.log('Cannot resolve active user email; skipping.');
    return;
  }

  let sentCount = 0;

  // 通道 1：扫描收件人为自己且主题含 [CL-AUTO] 的草稿，自动发出
  const drafts = GmailApp.getDrafts();
  for (const draft of drafts) {
    const msg = draft.getMessage();
    const subject = (msg.getSubject() || '').trim();
    const to = (msg.getTo() || '').toLowerCase();
    if (!subject.includes(SUBJECT_TAG)) continue;
    if (to && !to.includes(selfEmail.toLowerCase())) continue;

    try {
      const body = msg.getPlainBody() || '';
      const htmlBody = msg.getBody() || '';
      const opts = htmlBody ? { htmlBody: htmlBody } : {};
      GmailApp.sendEmail(selfEmail, subject, body, opts);
      draft.deleteDraft();
      sentCount++;
      Logger.log('[relay-draft] Sent self-email: ' + subject);
    } catch (err) {
      Logger.log('[relay-draft] Failed for "' + subject + '": ' + err);
    }
  }

  // 通道 2：扫描私有 Google Docs 前缀 CandleLedger_MailOutbox_*，发出后改名归档防重发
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

      // 首行若为 `SUBJECT: ...` 则取为邮件主题，否则由文档标题生成主题
      let subject = SUBJECT_TAG + ' ' + title.replace(OUTBOX_DOC_PREFIX, '');
      let body = rawText;
      const lines = rawText.split(/\r?\n/);
      if (lines[0] && /^SUBJECT\s*:/i.test(lines[0])) {
        subject = lines[0].replace(/^SUBJECT\s*:/i, '').trim();
        if (!subject.includes(SUBJECT_TAG)) subject = SUBJECT_TAG + ' ' + subject;
        body = lines.slice(1).join('\n').trim();
      }

      GmailApp.sendEmail(selfEmail, subject, body);
      file.setName(SENT_DOC_PREFIX + title);
      sentCount++;
      Logger.log('[relay-doc] Sent & archived self-email: ' + subject);
    } catch (err) {
      Logger.log('[relay-doc] Failed for "' + title + '": ' + err);
    }
  }

  Logger.log('CandleLedgerMailRelay cycle complete. sent=' + sentCount);
}
