import { cleanup, fireEvent, render } from '@testing-library/react';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ProjectCanvasViewport,
  type ProjectCanvasViewportHandle,
} from '../src/canvas/project-canvas-viewport.js';
import { componentTests } from '../../test/helpers/tags.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('zooms the Project canvas without rendering Project item content again', componentTests, () => {
  let renders = 0;
  function Item() {
    renders++;
    return <span>Project item</span>;
  }
  const { container, getByRole } = render(
    <ProjectCanvasViewport
      ref={createRef<ProjectCanvasViewportHandle>()}
      width={1200}
      height={800}
      areas={[]}
      boxes={[]}
      onCollapse={() => {}}
      onExpand={() => {}}
      onNavigate={() => {}}
      suppressCanvasClick={{ current: false }}
    >
      <Item />
    </ProjectCanvasViewport>
  );
  expect(container.querySelector('.cc-world')?.getAttribute('style')).toContain('scale(0.9)');
  fireEvent.click(getByRole('button', { name: 'Zoom in' }));
  expect(container.querySelector('.cc-world')?.getAttribute('style')).toContain('scale(1.08)');
  expect(renders).toBe(1);
});

it(
  'flushes the final drag position before pointer release and suppresses its background click',
  componentTests,
  () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((frame) => {
      frames.push(frame);
      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    const suppress = { current: false };
    const { container } = render(
      <ProjectCanvasViewport
        width={1200}
        height={800}
        areas={[]}
        boxes={[]}
        onCollapse={() => {}}
        onExpand={() => {}}
        onNavigate={() => {}}
        suppressCanvasClick={suppress}
      >
        <span>Project item</span>
      </ProjectCanvasViewport>
    );
    const viewport = container.querySelector<HTMLElement>('.cc-viewport');
    if (!viewport) throw new Error('Expected Project canvas viewport');
    viewport.setPointerCapture = () => {};
    const pointer = (type: string, x: number, y: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
      Object.defineProperty(event, 'pointerId', { value: 1 });
      fireEvent(viewport, event);
    };
    pointer('pointerdown', 10, 20);
    pointer('pointermove', 25, 45);
    pointer('pointermove', 40, 60);
    expect(frames).toHaveLength(1);
    pointer('pointerup', 45, 70);
    expect(container.querySelector('.cc-world')?.getAttribute('style')).toContain(
      'translate(47px,62px)'
    );
    expect(suppress.current).toBe(true);
  }
);

it(
  'pans and zooms at the pointer while leaving wheel events on navigation controls alone',
  componentTests,
  () => {
    const onNavigate = vi.fn();
    const { getByRole, getByText } = render(
      <ProjectCanvasViewport
        width={1200}
        height={800}
        areas={[]}
        boxes={[]}
        onCollapse={() => {}}
        onExpand={() => {}}
        onNavigate={onNavigate}
        suppressCanvasClick={{ current: false }}
      >
        <span>Project item</span>
      </ProjectCanvasViewport>
    );
    const item = getByText('Project item');
    const world = item.parentElement;
    const viewport = world?.parentElement;
    if (!world || !viewport) throw new Error('Expected Project canvas viewport');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 50, 680, 530));

    function wheel(target: HTMLElement, options: WheelEventInit) {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...options });
      fireEvent(target, event);
      return event.defaultPrevented;
    }

    expect(wheel(getByRole('button', { name: 'Zoom in' }), { deltaY: 20 })).toBe(false);
    expect(world.style.transform).toBe('translate(12px,12px) scale(0.9)');
    expect(onNavigate).not.toHaveBeenCalled();

    expect(wheel(item, { deltaX: 20, deltaY: 10 })).toBe(true);
    expect(world.style.transform).toBe('translate(-8px,2px) scale(0.9)');
    expect(wheel(item, { shiftKey: true, deltaY: 10 })).toBe(true);
    expect(world.style.transform).toBe('translate(-18px,2px) scale(0.9)');

    expect(wheel(item, { ctrlKey: true, clientX: 120, clientY: 80, deltaX: 20, deltaY: 100 })).toBe(
      true
    );
    const [x, y, scale] = world.style.transform.match(/-?[\d.]+/g)?.map(Number) ?? [];
    expect(scale).toBeCloseTo(0.9 * Math.exp(-0.2));
    expect((20 - x) / scale).toBeCloseTo((20 + 18) / 0.9);
    expect((30 - y) / scale).toBeCloseTo((30 - 2) / 0.9);
    expect(onNavigate).toHaveBeenCalledTimes(3);
  }
);

it(
  'fits and zooms with keyboard shortcuts while leaving focused text input alone',
  componentTests,
  () => {
    const { getByRole, getByText } = render(
      <ProjectCanvasViewport
        width={1200}
        height={800}
        areas={[]}
        boxes={[]}
        onCollapse={() => {}}
        onExpand={() => {}}
        onNavigate={() => {}}
        suppressCanvasClick={{ current: false }}
      >
        <span>Project item</span>
        <input aria-label="Search Project items" />
      </ProjectCanvasViewport>
    );
    const item = getByText('Project item');
    const world = item.parentElement;
    const viewport = world?.parentElement;
    if (!world || !viewport) throw new Error('Expected Project canvas viewport');
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 680, 530));

    const search = getByRole('textbox', { name: 'Search Project items' });
    search.focus();
    for (const key of ['f', '=', '-']) expect(fireEvent.keyDown(search, { key })).toBe(true);
    expect(world.style.transform).toBe('translate(12px,12px) scale(0.9)');
    search.blur();

    expect(fireEvent.keyDown(document.body, { key: 'F' })).toBe(false);
    expect(world.style.transform).toBe('translate(40px,20px) scale(0.5)');
    expect(fireEvent.keyDown(document.body, { key: '=' })).toBe(false);
    expect(world.style.transform).toContain('scale(0.6)');
    expect(fireEvent.keyDown(document.body, { key: '-' })).toBe(false);
    expect(world.style.transform).toContain('scale(0.5)');
  }
);
