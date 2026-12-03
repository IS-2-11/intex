// Opens and closes the Home and Get involved submenus in the public header
// (partials/header.ejs). Accessible disclosure pattern:
//   - the toggle button flips aria-expanded and the menu's hidden attribute
//   - focus leaving the dropdown, a click elsewhere, or Escape closes it
//   - Escape returns focus to the toggle so keyboard users don't get lost
// The top-level links still work without JavaScript.
(() => {
  const dropdowns = Array.from(document.querySelectorAll("[data-nav-dropdown]"));
  if (!dropdowns.length) return;

  // Single place that opens/closes a dropdown so ARIA state and visibility never disagree.
  const setOpen = (item, open) => {
    const toggle = item.querySelector(".nav-dropdown__toggle");
    const menu = item.querySelector(".nav-dropdown__menu");
    toggle.setAttribute("aria-expanded", String(open));
    menu.hidden = !open;
  };

  dropdowns.forEach((item) => {
    const toggle = item.querySelector(".nav-dropdown__toggle");
    toggle.addEventListener("click", () => {
      setOpen(item, toggle.getAttribute("aria-expanded") !== "true");
    });

    // Close when keyboard focus tabs out of this dropdown.
    item.addEventListener("focusout", (event) => {
      if (!item.contains(event.relatedTarget)) setOpen(item, false);
    });
  });

  // Close any dropdown when the user clicks somewhere else on the page.
  document.addEventListener("click", (event) => {
    dropdowns.forEach((item) => {
      if (!item.contains(event.target)) setOpen(item, false);
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const openItem = dropdowns.find((item) => item.querySelector(".nav-dropdown__toggle").getAttribute("aria-expanded") === "true");
    if (!openItem) return;
    setOpen(openItem, false);
    openItem.querySelector(".nav-dropdown__toggle").focus();
  });
})();
