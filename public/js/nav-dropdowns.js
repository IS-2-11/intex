(() => {
  const dropdowns = Array.from(document.querySelectorAll("[data-nav-dropdown]"));
  if (!dropdowns.length) return;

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

    item.addEventListener("focusout", (event) => {
      if (!item.contains(event.relatedTarget)) setOpen(item, false);
    });
  });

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
