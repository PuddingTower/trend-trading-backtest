/**
 * GengguiObservatoryAutoPublisher.gs (v3.0 · 多文档队列无损收割 + 纯云端交易时段准点心跳版)
 * ====================================================================================
 * 升级要点：
 *   1. 保留多文档队列无损收割：扫描近 6 小时内全部匹配的 `GengguiObservatoryReview_YYYY-MM-DD*`
 *      私有 Google Docs，SHA-256 集合去重，逐篇派发 `genggui-daily-review`；
 *   2. 新增纯云端准点心跳 `maybeDispatchCloudHeartbeat_`（零本机依赖，绕开 GitHub Actions
 *      原生 schedule cron 6~10 小时排队延迟，利用 repository_dispatch 2 秒级立即启动）：
 *      工作日（北京时间 Mon-Fri）：
 *        - 08:30 futures_day_pre   （09:00 日盘开盘前结算昨夜夜盘 + 刷新 gemini_task_brief.json）
 *        - 10:00 / 11:32 / 14:00 intraday （盘中实时刷新全A、90行业与赛场盘中触发快照）
 *        - 15:18 cn_close          （A股收盘准点结算 + 90行业 + uzi_shards + gemini_task_brief.json）
 *        - 20:30 futures_night_pre （21:00 夜盘开盘前结算日盘 + 刷新夜盘预挂单简报）
 *        - 21:40 bili_pre          （预抓取今晚待看 B 站复盘音轨与板书关键帧至 Pages，供 22:00/22:05 Gemini Task 零克隆精读）
 *   3. 拦截任何密钥与私有持仓表标识（CandleLedger_PrivateWatch / private_watch_positions）。
 */

const REPO_OWNER = 'PuddingTower';
const REPO_NAME = 'trend-trading-backtest';
const DISPATCH_EVENT = 'genggui-daily-review';
const HEARTBEAT_EVENT = 'genggui-cloud-sync';
const DOC_PREFIX = 'GengguiObservatoryReview_';
const DOC_TITLE_RE = /^GengguiObservatoryReview_\d{4}-\d{2}-\d{2}(?:[_-].*)?$/;
const SECRET_RE = /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|CandleLedger_PrivateWatch|private_watch_positions)/i;
const LOOKBACK_HOURS = 6;
const MAX_DISPATCH_PER_RUN = 4;
const MAX_REMEMBERED_HASHES = 60;

// 北京时间工作日准点心跳节点（[hour, minute, slot, arenaMode]）
const CLOUD_HEARTBEAT_SLOTS = [
  [8, 30, 'futures_day_pre', 'futures_day_pre'],
  [10, 0, 'intraday_1000', 'auto'],
  [11, 32, 'intraday_1132', 'auto'],
  [14, 0, 'intraday_1400', 'auto'],
  [15, 18, 'cn_close', 'auto'],
  [20, 30, 'futures_night_pre', 'futures_night_pre'],
  [21, 40, 'bili_pre', 'auto'],
];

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
function maybeDispatchCloudHeartbeat_(props, token, dispatchedCount) {
  if (dispatchedCount > 0) {
    Logger.log('[heartbeat] Skipped redundant heartbeat because ' + dispatchedCount + ' review doc(s) were just dispatched.');
    return;
  }
  const now = new Date();
  const ymd = Utilities.formatDate(now, 'Asia/Shanghai', 'yyyy-MM-dd');
  const dow = Number(Utilities.formatDate(now, 'Asia/Shanghai', 'u')); // 1=Mon .. 7=Sun
  if (dow > 5) return; // 周末静默

  const hh = Number(Utilities.formatDate(now, 'Asia/Shanghai', 'HH'));
  const mm = Number(Utilities.formatDate(now, 'Asia/Shanghai', 'mm'));
  const curMin = hh * 60 + mm;

  let matched = null;
  for (const s of CLOUD_HEARTBEAT_SLOTS) {
    const targetMin = s[0] * 60 + s[1];
    // 命中窗口：[target, target + 12 分钟]，兼容 GAS 每 5 分钟触发器抖动
    if (curMin >= targetMin && curMin <= targetMin + 12) {
      matched = s;
      break;
    }
  }
  if (!matched) return;

  const slotKey = ymd + '_' + matched[2];
  if (props.getProperty('LAST_HEARTBEAT_SLOT') === slotKey) return;

  const url = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/dispatches`;
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'GengguiObservatoryAutoPublisher/3.0',
    },
    payload: JSON.stringify({
      event_type: HEARTBEAT_EVENT,
      client_payload: {
        slot: matched[2],
        arenaMode: matched[3],
        triggeredAtBj: ymd + ' ' + Utilities.formatDate(now, 'Asia/Shanghai', 'HH:mm:ss'),
      },
    }),
    muteHttpExceptions: true,
  });
  const status = resp.getResponseCode();
  if (status !== 204) {
    throw new Error('Cloud heartbeat dispatch failed for ' + slotKey + ': HTTP ' + status + ' ' + resp.getContentText().slice(0, 300));
  }
  props.setProperty('LAST_HEARTBEAT_SLOT', slotKey);
  Logger.log('[heartbeat] Dispatched ' + HEARTBEAT_EVENT + ' slot=' + slotKey + ' arenaMode=' + matched[3] + ' -> HTTP 204');
}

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
    maybeDispatchCloudHeartbeat_(props, token, 0);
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
  maybeDispatchCloudHeartbeat_(props, token, dispatched);
}
