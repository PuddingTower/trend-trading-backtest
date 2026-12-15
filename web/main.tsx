import { render } from 'preact';
import { App } from './App';
import './styles/tokens.css';
import './styles/cockpit.css';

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
