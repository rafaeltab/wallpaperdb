import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import './index.css';
import './components/color-filter/color-filter.css';
import './components/profile/profile-edit-feedback.css';
import App from './App.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('Expected the application root element');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
);
