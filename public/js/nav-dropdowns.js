// Opens and closes the Home and Get involved submenus in the public header
// (partials/header.ejs). The parent word is a normal link with a small arrow inside it:
//   - mouse: hovering opens the submenu, and clicking the word goes to the page
//   - touch: the first tap opens the submenu, a second tap goes to the page
//   - keyboard: Enter or Down arrow opens it (Down also moves into it), a second Enter goes
//     to the page, and Escape closes it and puts focus back on the parent link
//   - focus leaving the dropdown or a click elsewhere closes it
// aria-expanded on the parent link keeps screen readers told whether the submenu is open.
// Without JavaScript the parent links still work and the submenus simply stay hidden.
(() => {
  const dropdowns = Array.from(document.querySelectorAll("[data-nav-dropdown]"));
  if (!dropdowns.length) return;

  const CLOSE_DELAY_MS = 250; // lets the pointer cross the small gap between link and menu
  const linkOf = (item) => item.querySelector(".nav-dropdown__link");
  const menuOf = (item) => item.querySelector(".nav-dropdown__menu");
  const isOpen = (item) => linkOf(item).getAttribute("aria-expanded") === "true";
  const timers = new Map();
  let lastPointer = "mouse";

  // Single place that opens/closes a dropdown so ARIA state and visibility never disagree.
  const setOpen = (item, open) => {
    clearTimeout(timers.get(item));
    if (open) dropdowns.forEach((other) => { if (other !== item) setOpen(other, false); });
    linkOf(item).setAttribute("aria-expanded", String(open));
    menuOf(item).hidden = !open;
  };

  document.addEventListener("pointerdown", (event) => { lastPointer = event.pointerType || "mouse"; }, true);

  dropdowns.forEach((item) => {
    const link = linkOf(item);
    link.setAttribute("aria-expanded", "false");
    link.setAttribute("aria-controls", menuOf(item).id);

    item.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "mouse") setOpen(item, true);
    });
    item.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "mouse") return;
      timers.set(item, setTimeout(() => setOpen(item, false), CLOSE_DELAY_MS));
    });

    // A mouse click follows the link. A tap, or Enter (a click with detail 0), opens the menu
    // first when it is closed; the next one follows the link.
    link.addEventListener("click", (event) => {
      const mouseClick = event.detail > 0 && lastPointer === "mouse";
      if (mouseClick || isOpen(item)) return;
      event.preventDefault();
      setOpen(item, true);
    });

    link.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowDown") return;
      event.preventDefault();
      setOpen(item, true);
      menuOf(item).querySelector("a").focus();
    });

    // Close when keyboard focus tabs out of this dropdown.
    item.addEventListener("focusout", (event) => {
      if (!item.contains(event.relatedTarget)) setOpen(item, false);
    });
  });

  // Close any dropdown when the user clicks or taps somewhere else on the page.
  document.addEventListener("click", (event) => {
    dropdowns.forEach((item) => {
      if (!item.contains(event.target) && isOpen(item)) setOpen(item, false);
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const openItem = dropdowns.find(isOpen);
    if (!openItem) return;
    setOpen(openItem, false);
    linkOf(openItem).focus();
  });
})();
