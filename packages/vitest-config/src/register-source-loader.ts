import { register } from "tsx/esm/api";

// Stryker runs Vitest in threads, where tsx's automatic preload skips Node 22.
register();
