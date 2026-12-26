import './styles/tokens.css';
import './styles/base.css';
import './styles/components.css';
import './styles/layout.css';
import './styles/match.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AuthProvider } from './auth/AuthProvider';
import { LiveProvider } from './live/LiveProvider';
import { registerServiceWorker } from './pwa/register';
import { toasts } from './state/toasts';

const root = document.getElementById('root');
if (!root) throw new Error('Missing #root element');

createRoot(root).render(
  <StrictMode>
    <AuthProvider>
      <LiveProvider>
        <App />
      </LiveProvider>
    </AuthProvider>
  </StrictMode>,
);

registerServiceWorker({
  onUpdate: (applyUpdate) =>
    toasts.push({
      key: 'sw-update',
      kind: 'info',
      text: 'Update available - reload',
      durationMs: null,
      action: { label: 'Reload', onClick: applyUpdate },
    }),
  onOfflineReady: () => toasts.push({ key: 'sw-offline', durationMs: 1800, kind: 'success', text: 'Ready to work offline' }),
});
