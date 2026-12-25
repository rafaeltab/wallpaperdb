import * as matchers from '@testing-library/jest-dom/matchers';
import type { TestingLibraryMatchers } from '@testing-library/jest-dom/matchers';
import { expect, vi } from 'vitest';

declare module 'vitest' {
  interface Matchers<R extends void | Promise<void>>
    extends TestingLibraryMatchers<{ asymmetricMatch: (value: unknown) => boolean }, R> {}
}

// Register on this workspace's Vitest instance; the jest-dom entry point can resolve another copy.
expect.extend(matchers);

// Mock window.matchMedia for components that use it (e.g., theme detection)
Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(), // deprecated
    removeListener: vi.fn(), // deprecated
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});

// jsdom's Blob cannot be read without FileReader.
Blob.prototype.arrayBuffer ??= function () {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
};

// Mock ResizeObserver for components that use it
globalThis.ResizeObserver = vi.fn(
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  }
);

// Mock DataTransfer for drag and drop tests
class MockDataTransfer {
  _files: File[] = [];

  constructor() {
    const self = this;
    this.items = {
      add(file: File) {
        self._files.push(file);
        return { kind: 'file', type: file.type, getAsFile: () => file };
      },
      get length() {
        return self._files.length;
      },
    } as unknown as DataTransferItemList;
  }

  items: DataTransferItemList;

  get files(): FileList {
    const files = this._files;
    return {
      length: files.length,
      item: (index: number) => files[index] || null,
      [Symbol.iterator]: function* () {
        for (const file of files) {
          yield file;
        }
      },
    } as unknown as FileList;
  }

  setData(): void {}
  getData(): string {
    return '';
  }
}

globalThis.DataTransfer = MockDataTransfer as unknown as typeof DataTransfer;

// Mock IntersectionObserver with controllable trigger for testing
type IntersectionCallback = (entries: IntersectionObserverEntry[]) => void;
const intersectionObserverCallbacks = new Set<{
  callback: IntersectionCallback;
  elements: Set<Element>;
}>();

class MockIntersectionObserver implements IntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin: string = '';
  readonly thresholds: ReadonlyArray<number> = [];
  private callback: IntersectionCallback;
  private elements = new Set<Element>();
  private registration: { callback: IntersectionCallback; elements: Set<Element> };

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback as IntersectionCallback;
    this.registration = { callback: this.callback, elements: this.elements };
    intersectionObserverCallbacks.add(this.registration);
  }

  observe(element: Element) {
    this.elements.add(element);
  }

  unobserve(element: Element) {
    this.elements.delete(element);
  }

  disconnect() {
    this.elements.clear();
    intersectionObserverCallbacks.delete(this.registration);
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

globalThis.IntersectionObserver =
  MockIntersectionObserver as unknown as typeof IntersectionObserver;

// Test helper to trigger intersection on all observers
export function triggerIntersection(isIntersecting: boolean) {
  intersectionObserverCallbacks.forEach(({ callback, elements }) => {
    const entries = Array.from(elements).map((element) => ({
      target: element,
      isIntersecting,
      intersectionRatio: isIntersecting ? 1 : 0,
      boundingClientRect: {} as DOMRectReadOnly,
      intersectionRect: {} as DOMRectReadOnly,
      rootBounds: null,
      time: Date.now(),
    }));
    if (entries.length > 0) {
      callback(entries);
    }
  });
}

// Helper to clear all observer registrations between tests
export function clearIntersectionObservers() {
  intersectionObserverCallbacks.clear();
}

// Mock Cache API for download functionality
const mockCache = {
  match: vi.fn(() => Promise.resolve(undefined)),
  put: vi.fn(() => Promise.resolve()),
  delete: vi.fn(() => Promise.resolve(true)),
  keys: vi.fn(() => Promise.resolve([])),
};

globalThis.caches = {
  open: vi.fn(() => Promise.resolve(mockCache)),
  delete: vi.fn(() => Promise.resolve(true)),
  has: vi.fn(() => Promise.resolve(false)),
  keys: vi.fn(() => Promise.resolve([])),
  match: vi.fn(() => Promise.resolve(undefined)),
} as unknown as CacheStorage;

// Mock URL.createObjectURL and URL.revokeObjectURL
globalThis.URL.createObjectURL = vi.fn(() => 'blob:mock-url');
globalThis.URL.revokeObjectURL = vi.fn();

// Mock navigator.clipboard
Object.defineProperty(navigator, 'clipboard', {
  value: {
    writeText: vi.fn(() => Promise.resolve()),
    readText: vi.fn(() => Promise.resolve('')),
  },
  writable: true,
  configurable: true,
});

// Mock navigator.share
Object.defineProperty(navigator, 'share', {
  value: vi.fn(() => Promise.resolve()),
  writable: true,
  configurable: true,
});
