import { createRoot } from 'react-dom/client';
import { FactoryApp } from './canvas/app';
const root = document.getElementById('root');
if (!root) throw new Error('Factory app root missing');
createRoot(root).render(<FactoryApp />);
