/**
 * GengguiObservatoryAutoPublisher.gs (v2.0 · 多文档队列无损收割版)
 * ==================================================================
 * 升级要点（解决全池多定时任务/并发分片覆盖丢单问题）：
 *   1. 不再只拉取“最新 1 篇”文档，而是扫描近 6 小时内全部匹配的
 *      `GengguiObservatoryReview_YYYY-MM-DD*` 私有 Google Docs；
 *   2. 使用 ScriptProperties 中的 `DISPATCHED_HASH_QUEUE`（保留最近 60 个 SHA-256）
 *      做精准集合去重，按文档最后修改时间正序逐篇派发；
 *   3. 每轮最多派发 4 篇（篇间间隔 15 秒，配合 GitHub Actions concurrency 排队串行合并），
 *      配合每 5 分钟定时触发器，确保 15:20 大盘 + 15:30 core + 15:35 ext1 + 15:40 ext2
 *      + 15:45 lowrr + 22:00 复盘 + 周六审计 + 策略孵化 100% 零漏单！
 *   4. 放行全部顶层载荷键：eveningReview / subagentOpinions / arenaDecisions /
 *      portalBrief / portalPatch / videoDigest / uziOverlay / visualCritic /
 *      weeklyAudit / strategyIncubator；
 *   5. 拦截任何密钥与私有持仓表标识（CandleLedger_PrivateWatch / private_watch_positions）。
 */

const REPO_OWNER = 'PuddingTower';
const REPO_NAME = 'trend-trading-backtest';
const DISPATCH_EVENT = 'genggui-daily-review';
const DOC_PREFIX = 'GengguiObservatoryReview_';
const DOC_TITLE_RE = /^GengguiObservatoryReview_\d{4}-\d{2}-\d{2}(?:[_-].*)?$/;
const SECRET_RE = /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)/i;
const LOOKBACK_HOURS = 6;
const MAX_DISPATCH_PER_RUN = 4;
const MAX_REMEMBERED_HASHES = 60;

function setupAll() {
  bootstrapTokenFromDrive();
  installTrigger();
  Logger.log('[setupAll] Done! Multi-doc queue publisher ready (every 5 min).');
}

function bootstrapTokenFromDrive() {
  const props = PropertiesService.getScriptProperties();
  let file = null;
  const folders = DriveApp.getFoldersByName('project_TrendTradingBacktest');
  while (folders.hasNext() && !file) {
    const it = folders.next().getFilesByName('github_token_trend_trading_backtest.json');
    if (it.hasNext()) file = it.next();
  }
  if (!file) {
    const it = DriveApp.getFilesByName('github_token_trend_trading_backtest.json');
    if (it.hasNext()) file = it.next();
  }
  if (!file) {
    throw new Error('Could not find github_token_trend_trading_backtest.json in Google Drive.');
  }
  const cred = JSON.parse(file.getBlob().getDataAsString('UTF-8'));
  const token = String(cred.token || cred.github_token || cred.pat || '').trim();
  if (!token) {
    throw new Error('Token field missing in github_token_trend_trading_backtest.json.');
  }
  const res = UrlFetchApp.fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}`, {
    method: 'get',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'GengguiObservatoryAutoPublisher/2.0',
    },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('GitHub token verification failed: HTTP ' + res.getResponseCode());
  }
  const repo = JSON.parse(res.getContentText());
  if (!repo.permissions || !repo.permissions.push) {
    throw new Error('GitHub token lacks push/contents:write permission on ' + REPO_OWNER + '/' + REPO_NAME);
  }
  props.setProperty('GITHUB_TOKEN', token);
  Logger.log('[bootstrapTokenFromDrive] Verified & stored GITHUB_TOKEN in ScriptProperties.');
}

function installTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const t of triggers) {
    if (t.getHandlerFunction() === 'syncLatestReviewToGitHub') {
      ScriptApp.deleteTrigger(t);
    }
  }
  ScriptApp.newTrigger('syncLatestReviewToGitHub')
    .timeBased()
    .everyMinutes(5)
    .create();
  Logger.log('[installTrigger] Installed 5-minute queue trigger for syncLatestReviewToGitHub.');
}

function resetLastHash() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty('LAST_DISPATCHED_HASH');
  props.deleteProperty('DISPATCHED_HASH_QUEUE');
  Logger.log('[resetLastHash] Cleared dispatch history.');
}

function extractJsonObject(rawText) {
  let text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('No JSON object found in Google Doc body.');
  }
  return JSON.parse(text.slice(start, end + 1));
}

function sha256Hex(str) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, str, Utilities.Charset.UTF_8);
  return bytes.map((b) => ('0' + ((b + 256) % 256).toString(16)).slice(-2)).join('');
}

function loadHashQueue(props) {
  const raw = props.getProperty('DISPATCHED_HASH_QUEUE');
  let arr = [];
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) arr = parsed;
    } catch (_) {}
  }
  const legacy = props.getProperty('LAST_DISPATCHED_HASH');
  if (legacy && !arr.includes(legacy)) {
    arr.push(legacy);
  }
  return arr.slice(-MAX_REMEMBERED_HASHES);
}

function saveHashQueue(props, arr, meta) {
  const trimmed = arr.slice(-MAX_REMEMBERED_HASHES);
  props.setProperties({
    DISPATCHED_HASH_QUEUE: JSON.stringify(trimmed),
    LAST_DISPATCHED_HASH: meta.hash,
    LAST_DISPATCHED_DATE: meta.date,
    LAST_DISPATCHED_DOC: meta.docTitle,
    LAST_DISPATCHED_AT: new Date().toISOString(),
  });
}

function isSupportedPayload(data) {
  return Boolean(
    data.eveningReview ||
    data.subagentOpinions ||
    data.arenaDecisions ||
    data.portalBrief ||
    data.portalPatch ||
    data.videoDigest ||
    data.uziOverlay ||
    data.visualCritic ||
    data.weeklyAudit ||
    data.strategyIncubator
  );
}

/**
 * 定时主任务（每 5 分钟）：扫描近 6 小时内全部匹配的私有 GengguiObservatoryReview_* 文档，
 * 按修改时间正序逐篇去重派发给 GitHub Actions，确保多分片/错峰任务零漏单。
 */
function syncLatestReviewToGitHub() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('GITHUB_TOKEN');
  if (!token) {
    throw new Error('GITHUB_TOKEN missing in ScriptProperties. Run setupAll() once first.');
  }

  const cutoffMs = Date.now() - LOOKBACK_HOURS * 3600 * 1000;
  const query = "mimeType = 'application/vnd.google-apps.document' and title contains '" + DOC_PREFIX + "' and trashed = false";
  const files = DriveApp.searchFiles(query);
  const candidates = [];
  while (files.hasNext()) {
    const f = files.next();
    const title = f.getName() || '';
    if (!DOC_TITLE_RE.test(title)) continue;
    const updatedMs = f.getLastUpdated().getTime();
    if (updatedMs >= cutoffMs) {
      candidates.push({ file: f, title: title, updatedMs: updatedMs });
    }
  }

  if (!candidates.length) {
    Logger.log('[sync] No recent GengguiObservatoryReview_* docs within ' + LOOKBACK_HOURS + 'h.');
    return;
  }

  // Sort oldest-first so core/base review lands before extended shards
  candidates.sort((a, b) => a.updatedMs - b.updatedMs);

  const hashQueue = loadHashQueue(props);
  let dispatched = 0;

  for (const cand of candidates) {
    if (dispatched >= MAX_DISPATCH_PER_RUN) break;
    const docId = cand.file.getId();
    const docTitle = cand.title;

    let bodyText = '';
    try {
      bodyText = DocumentApp.openById(docId).getBody().getText() || '';
    } catch (err) {
      Logger.log('[sync] Skip unreadable doc ' + docTitle + ': ' + err);
      continue;
    }
    if (!bodyText.trim()) {
      Logger.log('[sync] Skip empty doc (still writing?): ' + docTitle);
      continue;
    }
    if (SECRET_RE.test(bodyText)) {
      Logger.log('[security] Refused doc containing secret/private marker: ' + docTitle);
      continue;
    }

    let data;
    try {
      data = extractJsonObject(bodyText);
    } catch (err) {
      Logger.log('[sync] Skip malformed JSON in ' + docTitle + ': ' + err);
      continue;
    }

    const tradeDate = String(data.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) {
      Logger.log('[sync] Skip invalid date in ' + docTitle + ': ' + tradeDate);
      continue;
    }
    if (!isSupportedPayload(data)) {
      Logger.log('[sync] Skip unsupported payload keys in ' + docTitle);
      continue;
    }

    const canonical = JSON.stringify(data);
    const hash = sha256Hex(canonical);
    if (hashQueue.includes(hash)) {
      continue;
    }

    const gzBlob = Utilities.gzip(Utilities.newBlob(canonical, 'application/json', 'review.json'));
    const gzB64 = Utilities.base64Encode(gzBlob.getBytes());
    if (gzB64.length > 58000) {
      Logger.log('[sync] Skip oversized payload (' + gzB64.length + ' chars) in ' + docTitle);
      continue;
    }

    if (dispatched > 0) {
      Utilities.sleep(15000);
    }

    const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/dispatches`;
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'GengguiObservatoryAutoPublisher/2.0',
      },
      payload: JSON.stringify({
        event_type: DISPATCH_EVENT,
        client_payload: {
          date: tradeDate,
          doc_id: docId,
          doc_title: docTitle,
          sha256: hash,
          review_gz_b64: gzB64,
        },
      }),
      muteHttpExceptions: true,
    });

    const status = resp.getResponseCode();
    if (status !== 204) {
      throw new Error('GitHub repository_dispatch failed for ' + docTitle + ': HTTP ' + status + ' ' + resp.getContentText().slice(0, 400));
    }

    hashQueue.push(hash);
    saveHashQueue(props, hashQueue, { hash: hash, date: tradeDate, docTitle: docTitle });
    dispatched++;
    Logger.log('[sync] Dispatched ' + docTitle + ' (date=' + tradeDate + ', gz_b64=' + gzB64.length + 'B, sha256=' + hash.slice(0, 12) + ') -> HTTP 204');
  }

  Logger.log('[sync] Queue cycle done. scanned=' + candidates.length + ', dispatched=' + dispatched);
}
