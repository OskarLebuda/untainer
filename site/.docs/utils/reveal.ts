// The landing's entrances. A part marked `data-reveal` that is still below the screen when the
// page mounts is hidden, and shown once it scrolls into view (the styles are in LandingPage).
// What is on screen already is never touched, so nothing flashes when the prerendered page
// hydrates, and without script everything stays visible.

/**
 * Hide the marked parts below the screen and show each one once, as it enters the screen.
 *
 * @param root - The element whose `data-reveal` descendants are watched.
 * @returns A function that stops watching.
 */
export function watchReveals(root: HTMLElement): () => void {
  if (!('IntersectionObserver' in window)) return () => {};
  const seen = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        (entry.target as HTMLElement).dataset.reveal = 'in';
        seen.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -8% 0px' },
  );
  for (const el of root.querySelectorAll<HTMLElement>('[data-reveal]')) {
    if (el.getBoundingClientRect().top < window.innerHeight) continue;
    el.dataset.reveal = 'pending';
    seen.observe(el);
  }
  return () => seen.disconnect();
}
