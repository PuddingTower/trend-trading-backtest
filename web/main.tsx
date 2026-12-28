import { render } from 'preact';
import { App } from './App';
import './styles/tokens.css';
import './styles/cockpit.css';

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

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}

if (
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  (window.location.protocol === 'https:' ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw-genggui.js', { scope: './' }).catch(() => {
      // Service worker registration is best-effort on local dev servers
    });
  });
}
