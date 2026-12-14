import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@milkdown/kit/prose/view/style/prosemirror.css';
import '@milkdown/kit/prose/tables/style/tables.css';
import '@milkdown/kit/prose/gapcursor/style/gapcursor.css';
import 'katex/dist/katex.min.css';
import './styles/themes/github.css';
import './styles/themes/newsprint.css';
import './styles/themes/vue.css';
import './styles/themes/lapis.css';
import './styles/themes/night.css';
import './styles/themes/nord.css';
import './styles/document-typography.css';
import './styles/base.css';
import './styles/print.css';
import { App } from './App';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
