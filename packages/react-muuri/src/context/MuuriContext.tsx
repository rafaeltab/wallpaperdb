'use client';

import { createContext, useCallback, useMemo, type ReactNode } from 'react';
import type { MuuriContextValue, MuuriItem } from '../types/index.js';

/**
 * Context for sharing the Muuri grid instance and item management functions.
 * Default value is null when used outside of a MuuriProvider.
 */
export const MuuriContext = createContext<MuuriContextValue | null>(null);

MuuriContext.displayName = 'MuuriContext';

/**
 * Props for the MuuriProvider component
 */
export interface MuuriProviderProps {
  children?: ReactNode;
}

/**
 * Provides the Muuri context when there is no grid instance.
 */
export function MuuriProvider({ children }: MuuriProviderProps) {
  /**
   * Register an item element - no-op in basic provider
   */
  const registerItem = useCallback((_element: HTMLElement, _key: string): MuuriItem | null => {
    // No grid in basic provider
    return null;
  }, []);

  /**
   * Unregister an item - no-op in basic provider
   */
  const unregisterItem = useCallback((_key: string): void => {
    // No grid in basic provider
  }, []);

  const contextValue = useMemo<MuuriContextValue>(
    () => ({
      grid: null,
      registerItem,
      unregisterItem,
    }),
    [registerItem, unregisterItem]
  );

  return <MuuriContext.Provider value={contextValue}>{children}</MuuriContext.Provider>;
}
