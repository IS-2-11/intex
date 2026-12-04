// Layout changes are reflected in the cards immediately. The native form posts their DOM order.
"use strict";

(function initInquiryLayout() {
  const form = document.querySelector("[data-form-layout]");
  if (!form) return;
  const canvas = form.querySelector("[data-layout-canvas]");
  const status = form.querySelector("[data-layout-status]");
  let dragged = null;
  let target = null;

  const widgetFor = (element) => element.closest("[data-layout-widget]");
  function move(widget, destination, after) {
    if (!destination || widget === destination) return;
    canvas.insertBefore(widget, after ? destination.nextElementSibling : destination);
    const position = Array.from(canvas.children).indexOf(widget) + 1;
    status.textContent = widget.querySelector("[data-widget-label]").textContent + " moved to position " + position + ".";
  }

  canvas.querySelectorAll("[data-move]").forEach((button) => { button.hidden = false; });
  canvas.addEventListener("click", (event) => {
    const button = event.target.closest("[data-move]");
    if (!button) return;
    const widget = widgetFor(button);
    const down = button.dataset.move === "down";
    move(widget, down ? widget.nextElementSibling : widget.previousElementSibling, down);
    button.focus();
  });

  canvas.addEventListener("dragstart", (event) => {
    if (!event.target.closest("[data-drag-handle]")) return;
    dragged = widgetFor(event.target);
    dragged.setAttribute("data-dragging", "");
    event.dataTransfer.effectAllowed = "move";
    // Firefox needs a payload to start a native drag.
    event.dataTransfer.setData("text/plain", dragged.dataset.layoutWidget);
  });
  canvas.addEventListener("dragover", (event) => {
    const hovered = widgetFor(event.target);
    if (!dragged || !hovered || hovered === dragged) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (target) target.removeAttribute("data-drag-target");
    target = hovered;
    target.setAttribute("data-drag-target", "");
  });
  canvas.addEventListener("drop", (event) => {
    const destination = widgetFor(event.target);
    if (!dragged || !destination) return;
    event.preventDefault();
    const follows = Boolean(dragged.compareDocumentPosition(destination) & Node.DOCUMENT_POSITION_FOLLOWING);
    move(dragged, destination, follows);
  });
  canvas.addEventListener("dragend", () => {
    if (dragged) dragged.removeAttribute("data-dragging");
    if (target) target.removeAttribute("data-drag-target");
    dragged = null;
    target = null;
  });

  form.addEventListener("change", (event) => {
    const select = event.target;
    if (select.name === "form_width") {
      for (const option of select.options) canvas.classList.toggle("inquiry-form-width--" + option.value, option.selected);
    }
    if (select.matches("[data-widget-width]")) {
      const widget = widgetFor(select);
      for (const option of select.options) widget.classList.toggle("inquiry-widget--" + option.value, option.selected);
    }
  });
})();
