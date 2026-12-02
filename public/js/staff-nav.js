// Staff menu: folded behind "Menu" on phones, always open on wide screens (where the toggle is hidden).
// Loaded right after the menu so it runs before the page is painted. No script: the menu stays open.
(function () {
  var menu = document.getElementById("staff-menu");
  if (!menu || !window.matchMedia) return;
  var wide = window.matchMedia("(min-width: 860px)");
  function sync() { menu.open = wide.matches; }
  sync();
  if (wide.addEventListener) wide.addEventListener("change", sync);
})();
