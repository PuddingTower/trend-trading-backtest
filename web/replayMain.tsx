import { render } from 'preact';
import './styles/tokens.css';
import './styles/replayPro.css';
import { ReplayTerminalApp } from './replay/ReplayTerminalApp.tsx';

function syncThemeColorMeta(): void {
  if (typeof document === 'undefined') return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  const theme = document.documentElement.getAttribute('data-theme');
  meta.setAttribute('content', theme === 'light' ? '#F5F5F2' : '#090A0D');
}

if (typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
  syncThemeColorMeta();
  const observer = new MutationObserver(syncThemeColorMeta);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
}

const rootEl = document.getElementById('replay-root');
if (rootEl) {
  render(<ReplayTerminalApp />, rootEl);
}
