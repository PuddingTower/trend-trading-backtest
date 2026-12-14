/** 双工作台入口：注入共享 shell，应用市场配置，再启动复盘应用。 */
import { MARKET_PROFILES, applyMarketProfile } from './marketProfiles.js';

const profile = MARKET_PROFILES[document.body.dataset.market];
const root = document.getElementById('app-root');

function fail(message) {
  root.textContent = '';
  const box = document.createElement('div');
  box.className = 'boot-error';
  box.textContent = message;
  root.appendChild(box);
}

if (!profile) {
  fail(`未知的工作台入口：${document.body.dataset.market || '(空)'}`);
  throw new Error(`unknown market: ${document.body.dataset.market}`);
}

async function fetchShellHtml() {
  const baseUrl = new URL('./shell.html', import.meta.url);
  for (let attempt = 0; attempt < 2; attempt++) {
    const url = attempt === 0 ? baseUrl : new URL(`./shell.html?r=${Date.now()}`, import.meta.url);
    const res = await fetch(url, { cache: attempt === 0 ? 'no-cache' : 'reload' });
    if (!res.ok) {
      if (attempt === 1) throw new Error(`shell.html 返回 ${res.status}`);
      continue;
    }
    const html = await res.text();
    if (html && html.trim().length > 100) return html;
    if (attempt === 1) throw new Error('shell.html 返回空内容，请刷新重试');
  }
  throw new Error('shell.html 载入失败');
}

try {
  const html = await fetchShellHtml();
  root.innerHTML = html;
  applyMarketProfile(profile);
  document.documentElement.dataset.market = profile.id;
  window.__CANDLE_LEDGER_BOOTED__ = true;
  const { bootReplayApp } = await import('./replayApp.js');
  bootReplayApp(profile);
} catch (err) {
  fail(`工作台载入失败：${err && err.message ? err.message : err}`);
  throw err;
}
