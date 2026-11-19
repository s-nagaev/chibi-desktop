import { mount } from 'svelte';
import App from './App.svelte';
import '../styles.css';
import '../themes.css';
import './app.css';

// Suppress the native WKWebView context menu (Reload / Inspect Element).
// App-specific menus (e.g. the thread-row menu) keep working: their Svelte
// handlers run independently of this document-level listener.
document.addEventListener('contextmenu', (event) => event.preventDefault());

const app = mount(App, {
  target: document.getElementById('app') as HTMLElement,
});

export default app;
