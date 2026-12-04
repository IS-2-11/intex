// The native form posts the canvas's DOM order and the selected sizes after each gesture.
"use strict";

(function initInquiryLayout() {
  const form = document.querySelector("[data-form-layout]");
  if (!form) return;
  const canvas = form.querySelector("[data-layout-canvas]");
  const status = form.querySelector("[data-layout-status]");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const columns = { third: 4, half: 6, "two-thirds": 8, full: 12 };
  const animations = new WeakMap();
  let drag = null;
  let target = null;
  let resize = null;

  const widgetFor = (element) => element.closest("[data-layout-widget]");
  const labelFor = (widget) => widget.querySelector("[data-widget-label]").textContent;

  // Use the previous screen positions to show each card moving to its new grid position.
  function snapshot() {
    if (reducedMotion.matches) return [];
    return Array.from(canvas.children, (widget) => {
      const box = widget.getBoundingClientRect();
      animations.get(widget)?.cancel();
      return [widget, box];
    });
  }

  function settle(before, landed = null) {
    for (const [widget, old] of before) {
      const box = widget.getBoundingClientRect();
      const snapped = landed?.widget === widget;
      const x = (snapped ? landed.x : old.left) - box.left;
      const y = (snapped ? landed.y : old.top) - box.top;
      if (!snapped && Math.abs(x) < 1 && Math.abs(y) < 1) continue;
      const frames = [{ transform: `translate(${x}px, ${y}px)` }];
      if (snapped) frames.push({ transform: "translate(0, 0) scale(1.018)", offset: 0.83 });
      frames.push({ transform: "translate(0, 0)" });
      animations.set(widget, widget.animate(frames, {
        duration: snapped ? 250 : 180, easing: "cubic-bezier(.2, .75, .25, 1)",
      }));
    }
  }

  function move(widget, destination, after, landed = null) {
    if (!destination || widget === destination) return;
    const before = snapshot();
    canvas.insertBefore(widget, after ? destination.nextElementSibling : destination);
    settle(before, landed);
    const position = Array.from(canvas.children).indexOf(widget) + 1;
    status.textContent = labelFor(widget) + " moved to position " + position + ".";
  }

  function redrawSize(widget, select) {
    if (select.matches("[data-widget-width]")) {
      for (const option of select.options) widget.classList.toggle("inquiry-widget--" + option.value, option.selected);
    } else {
      widget.querySelector("[data-size-preview]").dataset.previewSize = select.value;
    }
  }

  canvas.querySelectorAll("[data-move], [data-resize]").forEach((control) => { control.hidden = false; });
  canvas.addEventListener("click", (event) => {
    const button = event.target.closest("[data-move]");
    if (!button) return;
    const widget = widgetFor(button);
    const down = button.dataset.move === "down";
    move(widget, down ? widget.nextElementSibling : widget.previousElementSibling, down);
    button.focus();
  });

  canvas.addEventListener("dragstart", (event) => {
    if (!event.target.closest("[data-drag-handle]") || resize) return;
    const widget = widgetFor(event.target);
    const box = widget.getBoundingClientRect();
    const x = Math.round(Math.max(0, Math.min(box.width, event.clientX - box.left)));
    const y = Math.round(Math.max(0, Math.min(box.height, event.clientY - box.top)));
    drag = { widget, x, y };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", widget.dataset.layoutWidget);
    event.dataTransfer.setDragImage(widget, x, y);
    // Dim the spot it came from after the browser has captured the whole card.
    requestAnimationFrame(() => {
      if (drag?.widget === widget) widget.setAttribute("data-dragging", "");
    });
  });

  canvas.addEventListener("dragover", (event) => {
    const hovered = widgetFor(event.target);
    if (!drag || !hovered || hovered === drag.widget) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (target === hovered) return;
    target?.removeAttribute("data-drag-target");
    target = hovered;
    const after = drag.widget.compareDocumentPosition(hovered) & Node.DOCUMENT_POSITION_FOLLOWING;
    target.dataset.dragTarget = after ? "after" : "before";
  });

  function finishDrag() {
    drag?.widget.removeAttribute("data-dragging");
    target?.removeAttribute("data-drag-target");
    drag = null;
    target = null;
  }

  canvas.addEventListener("drop", (event) => {
    const destination = widgetFor(event.target);
    if (!drag || !destination) return;
    event.preventDefault();
    const { widget, x, y } = drag;
    const after = Boolean(widget.compareDocumentPosition(destination) & Node.DOCUMENT_POSITION_FOLLOWING);
    finishDrag();
    move(widget, destination, after, { widget, x: event.clientX - x, y: event.clientY - y });
  });
  canvas.addEventListener("dragend", finishDrag);

  function widthStops() {
    const style = getComputedStyle(canvas);
    const gap = parseFloat(style.columnGap);
    const content = canvas.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const track = (content - 11 * gap) / 12;
    return Object.entries(columns).map(([value, span]) => [value, track * span + gap * (span - 1)]);
  }

  canvas.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest("[data-resize]");
    if (!handle || resize || drag || event.button !== 0) return;
    const widget = widgetFor(handle);
    const width = handle.dataset.resize === "width";
    const select = widget.querySelector(width ? "[data-widget-width]" : "[data-widget-height]");
    const preview = widget.querySelector("[data-size-preview]");
    const stops = width ? widthStops() : Array.from(select.options, (option) => [
      option.value, parseFloat(getComputedStyle(preview).getPropertyValue("--text-preview-" + option.value)),
    ]);
    const initialSize = stops.find(([value]) => value === select.value)[1];
    resize = { widget, handle, select, stops, initialSize, original: select.value, width,
      origin: width ? event.clientX : event.clientY, pointer: event.pointerId };
    event.preventDefault();
    widget.setAttribute("data-resizing", "");
    handle.setPointerCapture(event.pointerId);
  });

  canvas.addEventListener("pointermove", (event) => {
    if (resize?.pointer !== event.pointerId) return;
    const { select, stops, width, initialSize, origin, widget } = resize;
    const desired = initialSize + (width ? event.clientX : event.clientY) - origin;
    let closest = stops[0];
    for (const stop of stops) {
      if (Math.abs(stop[1] - desired) < Math.abs(closest[1] - desired)) closest = stop;
    }
    if (select.value === closest[0]) return;
    select.value = closest[0];
    redrawSize(widget, select);
  });

  function finishResize(event) {
    if (resize?.pointer !== event.pointerId) return;
    const { handle, widget, select, original, pointer } = resize;
    resize = null;
    widget.removeAttribute("data-resizing");
    if (event.type === "pointercancel") {
      select.value = original;
      redrawSize(widget, select);
    } else if (select.value !== original) {
      status.textContent = labelFor(widget) + " resized to " + select.selectedOptions[0].textContent + ".";
    }
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
  }
  canvas.addEventListener("pointerup", finishResize);
  canvas.addEventListener("pointercancel", finishResize);
  canvas.addEventListener("lostpointercapture", finishResize);

  form.addEventListener("change", (event) => {
    const select = event.target;
    if (select.name === "form_width") {
      for (const option of select.options) canvas.classList.toggle("inquiry-form-width--" + option.value, option.selected);
    }
    if (select.matches("[data-widget-width], [data-widget-height]")) redrawSize(widgetFor(select), select);
  });
})();
