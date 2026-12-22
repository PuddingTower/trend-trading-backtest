import { render } from 'preact';
import './styles/replayPro.css';
import { ReplayTerminalApp } from './replay/ReplayTerminalApp.tsx';

const rootEl = document.getElementById('replay-root');
if (rootEl) {
  render(<ReplayTerminalApp />, rootEl);
}
