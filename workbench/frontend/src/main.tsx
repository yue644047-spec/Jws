import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/studio.css';
import './styles/workspace.css';
import './styles/project-manager.css';
import './styles/live-interaction.css';
import './styles/director.css';
import { App } from './App';
import { LiveAudience } from './components/LiveAudience';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {new URLSearchParams(window.location.search).get('liveAudience') === '1' ? <LiveAudience /> : <App />}
  </StrictMode>,
);
