// Staff menu: folded behind "Menu" on phones, always open on wide screens (where the toggle is hidden).
// Loaded right after the menu so it runs before the page is painted. No script: the menu stays open.
//
// On wide screens the menu scrolls on its own (admin.css). Opening a page reloads it, so this keeps
// the menu where it was: the scroll position is saved when you leave a page and put back on the next
// one. If nothing was saved (or storage is blocked), the current page's link is scrolled into view.
// It also sets --staff-header-h to the real header height so the menu fits exactly below it.
(function () {
  var menu = document.getElementById("staff-menu");
  if (!menu || !window.matchMedia) return;
  var wide = window.matchMedia("(min-width: 860px)");
  function sync() { menu.open = wide.matches; }
  sync();
  if (wide.addEventListener) wide.addEventListener("change", sync);

  var nav = menu.closest ? menu.closest(".staff-nav") : null;
  var header = document.querySelector(".site-header--staff");
  if (header) document.documentElement.style.setProperty("--staff-header-h", header.offsetHeight + "px");
  if (!nav) return;

  var KEY = "srca-staff-nav-scroll";
  var restored = false;
  try {
    var saved = sessionStorage.getItem(KEY);
    if (saved !== null) { nav.scrollTop = Number(saved) || 0; restored = true; }
  } catch (e) { /* storage blocked: fall back to showing the current link */ }

  var current = nav.querySelector('a[aria-current="page"]');
  if (current) {
    var top = current.getBoundingClientRect().top - nav.getBoundingClientRect().top + nav.scrollTop;
    var outOfView = top < nav.scrollTop || top + current.offsetHeight > nav.scrollTop + nav.clientHeight;
    if (!restored || outOfView) nav.scrollTop = Math.max(0, top - nav.clientHeight / 2);
  }

  function save() {
    try { sessionStorage.setItem(KEY, String(nav.scrollTop)); } catch (e) { /* ignore */ }
  }
  window.addEventListener("pagehide", save);
  nav.addEventListener("click", save);
})();
