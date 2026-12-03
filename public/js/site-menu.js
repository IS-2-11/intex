// Right-side site menu (the hamburger <details data-site-menu> in partials/header.ejs).
// <details>/<summary> opens and closes it without JavaScript; this script only adds the expected
// extras: a click outside or focus leaving the menu closes it, and Escape closes it and returns
// focus to the menu button so keyboard users don't get lost.
(() => {
  const menu = document.querySelector("[data-site-menu]");
  if (!menu) return;
  const toggle = menu.querySelector("summary");

  const closeAndFocus = () => {
    menu.open = false;
    toggle.focus();
  };

  document.addEventListener("click", (event) => {
    if (!menu.open) return;
    if (event.target === menu) closeAndFocus();
    else if (!menu.contains(event.target)) menu.open = false;
  });

  menu.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
  });

  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !menu.open) return;
    closeAndFocus();
  });
})();
