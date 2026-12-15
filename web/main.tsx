import { render } from 'preact';
import { App } from './App';
import './styles/tokens.css';
import './styles/cockpit.css';

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
