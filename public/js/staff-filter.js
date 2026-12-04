/*
 * Staff list filters apply as soon as a choice changes (Inquiries, Field reports > All, Financial
 * reports). Forms opt in with data-auto-filter. Without this script the Filter / Show button still
 * submits the same GET form, so nothing breaks when JavaScript is off.
 *
 * Only dropdowns, checkboxes and date pickers submit on change; text boxes still wait for Enter or
 * the button so the page does not reload mid-typing. After the reload, focus goes back to the
 * control that was changed so keyboard users keep their place.
 */
"use strict";

(function initStaffFilters() {
  const KEY = "srca-staff-filter-focus";

  try {
    const id = sessionStorage.getItem(KEY);
    if (id) {
      sessionStorage.removeItem(KEY);
      const el = document.getElementById(id);
      if (el && el.closest("form[data-auto-filter]")) el.focus({ preventScroll: true });
    }
  } catch (_) { /* storage blocked: focus simply starts at the top */ }

  document.addEventListener("change", (event) => {
    const el = event.target;
    const form = el.closest && el.closest("form[data-auto-filter]");
    if (!form) return;
    const auto = el.tagName === "SELECT" || el.type === "checkbox" || el.type === "radio" || el.type === "date";
    if (!auto) return;
    if (el.type === "date" && el.value && !el.checkValidity()) return; // half-typed date
    try { if (el.id) sessionStorage.setItem(KEY, el.id); } catch (_) { /* ignore */ }
    if (typeof form.requestSubmit === "function") form.requestSubmit();
    else form.submit();
  });
})();
