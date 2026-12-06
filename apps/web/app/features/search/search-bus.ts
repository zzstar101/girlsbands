// Lightweight pub-sub for the phone search overlay so bars and pages can open it without pulling
// the SearchOverlay component (and its modal/UI tree) into the desktop initial bundle.
let overlay: HTMLDivElement | null = null;
let field: HTMLInputElement | null = null;
export const searchOpener: { current: HTMLElement | null } = { current: null };
let open = false;
let openedAt = "default";
const listeners = new Set<() => void>();

export function subscribeSearch(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function isSearchOpen(): boolean {
  return open;
}

export function searchOpenedAt(): string {
  return openedAt;
}

export function setSearchOpen(next: boolean): void {
  open = next;
  for (const l of listeners) l();
}

export function registerSearchDom(panel: HTMLDivElement | null, input: HTMLInputElement | null): void {
  overlay = panel;
  field = input;
}

/** Opens the search over the page; call it from the tap itself so the keyboard comes up. */
export function openSearch(query = "", trigger?: HTMLElement): void {
  if (!open) searchOpener.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  openedAt = (window.history.state as { key?: string } | null)?.key ?? "default";
  if (overlay && field) {
    overlay.inert = false; // closed, it is inert, and nothing inside an inert overlay takes focus
    field.value = query;
    field.focus({ preventScroll: true });
  }
  setSearchOpen(true);
}
