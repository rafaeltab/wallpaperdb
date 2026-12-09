import './canvas/activity.css';
import './canvas/project-canvas-motion.css';
import './canvas/canvas.css';
import './canvas/style.css';
import { createRoot } from 'react-dom/client';
import { FactoryApp } from './canvas/app.js';
const root = document.getElementById('root');
if (!root) throw new Error('Factory app root missing');
createRoot(root).render(<FactoryApp />);
