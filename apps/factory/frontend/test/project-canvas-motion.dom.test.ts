import { expect, it, vi } from 'vitest';
import { synchronizeProjectActivity } from '../src/canvas/project-canvas-motion.js';
import { functionalDetailTests } from '../../test/helpers/tags.js';

it(
  'aligns each Project activity pulse once and keeps other animations on their own clocks',
  functionalDetailTests,
  () => {
    class TestCssAnimation {
      startTime = 0;
      constructor(readonly animationName: string) {}
    }

    const projectDocument = document.implementation.createHTMLDocument('Project activity');
    Object.defineProperty(projectDocument, 'timeline', { value: { currentTime: 500 } });
    const root = projectDocument.createElement('div');
    const item = projectDocument.createElement('div');
    root.append(item);

    const initial = new TestCssAnimation('cc-activity-pulse');
    const otherCssAnimation = new TestCssAnimation('highlight');
    const nonCssAnimation = { startTime: 10 };
    Object.defineProperty(root, 'getAnimations', {
      value: () => [initial, otherCssAnimation, nonCssAnimation],
    });

    vi.stubGlobal('CSSAnimation', TestCssAnimation);
    try {
      const dispose = synchronizeProjectActivity(root);
      try {
        expect(initial.startTime).toBe(500);
        expect(otherCssAnimation.startTime).toBe(0);
        expect(nonCssAnimation.startTime).toBe(10);

        initial.startTime = 900;
        const later = new TestCssAnimation('cc-activity-pulse');
        Object.defineProperty(item, 'getAnimations', { value: () => [initial, later] });
        const start = new Event('animationstart', { bubbles: true });
        Object.defineProperty(start, 'animationName', { value: 'cc-activity-pulse' });
        item.dispatchEvent(start);

        expect(initial.startTime).toBe(900);
        expect(later.startTime).toBe(500);
      } finally {
        dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  }
);
