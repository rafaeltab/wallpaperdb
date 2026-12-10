'use client';

import { createContext, useMemo, type ReactNode } from 'react';
import type { ItemContextValue, MuuriItem } from '../types/index.js';

/**
 * Context for sharing item-specific data within a MuuriItem component.
 * Default value is null when used outside of an ItemProvider.
 */
export const ItemContext = createContext<ItemContextValue | null>(null);

ItemContext.displayName = 'ItemContext';

/**
 * Props for the ItemProvider component
 */
export interface ItemProviderProps {
  /** The unique key for this item */
  itemKey: string;
  /** Child components */
  children?: ReactNode;
}

/**
 * Provider component that manages the item context.
 * Used internally by MuuriItem to provide item-specific context to its children.
 */
export function ItemProvider({ itemKey, children }: ItemProviderProps) {
  // Item is null in the basic provider - actual item is set by MuuriItem component
  const item: MuuriItem | null = null;

  const contextValue = useMemo<ItemContextValue>(
    () => ({
      item,
      itemKey,
    }),
    [item, itemKey]
  );

  return <ItemContext.Provider value={contextValue}>{children}</ItemContext.Provider>;
}
