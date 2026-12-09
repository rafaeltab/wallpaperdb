import { readFileSync } from 'node:fs';
import type {
  ItemDependencyLink,
  ItemDependencyLinkInput,
} from '../../../src/canvas/item-dependency-links.js';

export const itemDependencyLinkGoldens: {
  name: string;
  input: ItemDependencyLinkInput;
  links: ItemDependencyLink[];
}[] = JSON.parse(readFileSync(new URL('./item-dependency-links.json', import.meta.url), 'utf8'));
