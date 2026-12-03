// Small visual effects for the public home, About, Get involved and stories pages
// (loaded only on those pages by layouts/main.ejs):
//   1. Scroll reveal: elements with data-reveal fade in when they enter the screen
//      (IntersectionObserver, each element observed once then released).
//   2. Gentle parallax: photo rows shift a little as you scroll, via a CSS variable.
//   3. Keeps --site-header-height in sync so sticky sections sit below the header.
// Everything is skipped for visitors who ask for reduced motion, and the page works fully
// without this script (progressive enhancement). Plain browser JavaScript, no libraries.
(() => {
  const root = document.documentElement;
  const header = document.querySelector(".site-header");
  const rows = Array.from(document.querySelectorAll(".pillar-row, .stories-hero, .option-row, .approach-row, .mission"));
  const revealItems = Array.from(document.querySelectorAll("[data-reveal]"));
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;

  const measureHeader = () => {
    if (header) root.style.setProperty("--site-header-height", `${header.getBoundingClientRect().height}px`);
  };

  // Runs at most once per animation frame (see scheduleParallax) so scrolling stays smooth.
  const updateParallax = () => {
    frame = 0;
    if (reduceMotion.matches) return;

    const viewportHeight = window.innerHeight;
    rows.forEach((row) => {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom < 0 || bounds.top > viewportHeight) return;
      // 0 when the row enters at the bottom, 1 when it leaves at the top; offset ranges +-32px.
      const progress = (viewportHeight - bounds.top) / (viewportHeight + bounds.height);
      const offset = (0.5 - progress) * 64;
      row.style.setProperty("--parallax-offset", `${offset.toFixed(1)}px`);
    });
  };

  const scheduleParallax = () => {
    if (!frame) frame = window.requestAnimationFrame(updateParallax);
  };

  // Only hide-then-reveal when the browser supports it; otherwise content just shows normally.
  if (!reduceMotion.matches && "IntersectionObserver" in window && revealItems.length) {
    root.classList.add("has-scroll-reveal");
    const revealObserver = new IntersectionObserver((entries, observer) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add("is-visible");
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.14, rootMargin: "0px 0px -3% 0px" });
    revealItems.forEach((item) => revealObserver.observe(item));
  }

  // Initial run, then keep measurements fresh on resize/scroll (passive listeners don't block scrolling).
  measureHeader();
  if (header && "ResizeObserver" in window) new ResizeObserver(measureHeader).observe(header);
  window.addEventListener("resize", () => {
    measureHeader();
    scheduleParallax();
  }, { passive: true });
  window.addEventListener("scroll", scheduleParallax, { passive: true });
  window.addEventListener("pageshow", scheduleParallax);
  reduceMotion.addEventListener?.("change", scheduleParallax);
  scheduleParallax();
})();
