import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, vi } from "vitest";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = "";
  document.body.classList.remove("modal-open");
});

// jsdom has no layout, so `offsetParent` is always null; the dialog focus trap only needs elements to count as visible.
Object.defineProperty(HTMLElement.prototype, "offsetParent", { get: () => document.body, configurable: true });

// Radix popovers measure their anchors.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver ??= ResizeObserverStub;
HTMLElement.prototype.scrollIntoView ??= () => {};

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
}
