/*
 * "Are you sure?" for destructive staff buttons (12-04). A form opts in with
 * data-confirm="question"; the browser's own confirm box asks it before the form is sent.
 * Cancel = nothing is sent. Without JavaScript the form still works (the server checks
 * permissions either way), so this is a safety net against a mis-click, not a security control.
 */
"use strict";

document.addEventListener("submit", (event) => {
  const form = event.target;
  const question = form && form.getAttribute && form.getAttribute("data-confirm");
  if (question && !window.confirm(question)) event.preventDefault();
}, true);
