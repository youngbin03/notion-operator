import './style.css';
import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import App from './App';

const root = document.getElementById('root');
if (!root) throw new Error('#root element not found');

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
