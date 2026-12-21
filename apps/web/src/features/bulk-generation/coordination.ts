const activeCommands = new WeakMap<object, Set<string>>();

export function reserveCommand(owner: object, resourceKey: string): (() => void) | null {
  let active = activeCommands.get(owner);
  if (!active) {
    active = new Set();
    activeCommands.set(owner, active);
  }
  if (active.has(resourceKey)) return null;
  active.add(resourceKey);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active.delete(resourceKey);
  };
}
