/*
 * Story editor (Records & lists > Stories), 12-04: picking a photo from a field report ticks the
 * consent record of each person in that photo (data-consents on the photo's checkbox), so the story
 * is covered when it is published. Unticking a photo leaves the consents ticked (a person may also
 * be in the story text); untick them by hand if they are not. The server adds a picked photo's
 * consents again on save, so this script is a convenience, not the rule.
 */
"use strict";

(function initStoryPhotos() {
  const box = document.querySelector("[data-story-photos]");
  if (!box) return;
  const form = box.closest("form");
  const status = box.querySelector("[data-story-photos-status]");

  box.addEventListener("change", (event) => {
    const input = event.target;
    if (!input.matches('input[type="checkbox"][data-consents]') || !input.checked) return;
    const ids = (input.getAttribute("data-consents") || "").split(",").filter(Boolean);
    const names = [];
    for (const id of ids) {
      const consent = form.querySelector(`input[name="consent_ids"][value="${CSS.escape(id)}"]`);
      if (!consent) continue;
      if (!consent.checked) {
        consent.checked = true;
        const label = consent.closest("label");
        if (label) {
          label.hidden = false; // the name filter may have hidden it
          names.push(label.textContent.trim().split(" (")[0]);
        }
      }
    }
    if (status) {
      status.textContent = names.length
        ? `Consent ticked for: ${names.join(", ")}.`
        : ids.length ? "The people in this photo were already ticked." : "This photo shows no people, so no consent was needed.";
    }
  });
})();
