/*
 * Progressive enhancement for the CRM inquiry detail page (/admin/inquiries/:id).
 *
 * Why an external script instead of inline JS?
 *   The app enforces a strict Content-Security-Policy (script-src 'self', no 'unsafe-inline').
 *   Intercepting [data-crm-ajax] forms here lets staff click Re-run triage, Accept, Change,
 *   Generate draft reply, Save status, and Assign owner without losing scroll position or
 *   triggering a full page reload, while keeping standard POST + CSRF fallback if JS is off.
 *   Every DOM update uses textContent / element properties (never innerHTML) to prevent XSS.
 */
"use strict";

(function initCrmInquiry() {
  const statusBanner = document.getElementById("crm-live-status");
  if (!statusBanner) return;

  const busyLabels = {
    "triage-run": "Running...",
    "triage-accept": "Accepting...",
    "triage-change": "Applying...",
    draft: "Drafting...",
    status: "Saving...",
    owner: "Assigning...",
  };

  function showToast(message, isError) {
    const p = statusBanner.querySelector("p");
    if (!p || !message) return;
    p.textContent = message;
    statusBanner.classList.toggle("crm-toast--error", Boolean(isError));
    statusBanner.setAttribute("role", isError ? "alert" : "status");
    statusBanner.hidden = false;
  }

  function updateSuggestion(suggestion) {
    if (!suggestion) return;
    const bar = document.getElementById("crm-triage-bar");
    if (!bar) return;

    bar.classList.toggle("crm-triage-bar--spam", Boolean(suggestion.spam_flag));
    const sourceEl = bar.querySelector("[data-triage-source]");
    const valuesEl = bar.querySelector("[data-triage-values]");
    if (sourceEl) sourceEl.textContent = suggestion.sourceLabel || "";
    if (valuesEl) valuesEl.hidden = false;

    const setText = (sel, text) => {
      const el = bar.querySelector(sel);
      if (el) el.textContent = text;
    };
    setText("[data-triage-type]", suggestion.type_name || "");
    setText("[data-triage-pillar]", suggestion.pillar_name || "none");
    setText("[data-triage-value]", suggestion.likely_value || "unknown");
    setText("[data-triage-owner]", suggestion.owner_first ? `${suggestion.owner_first} ${suggestion.owner_last}` : "none");
    setText("[data-triage-spam]", suggestion.spam_flag ? "Looks like spam (nothing is deleted)" : "Not spam");

    bar.querySelectorAll("[data-triage-has-suggestion]").forEach((el) => {
      el.hidden = false;
    });

    // Keep the Change drawer dropdowns synchronized with the newest suggestion.
    const tcType = document.getElementById("tc-type");
    const tcPillar = document.getElementById("tc-pillar");
    const tcOwner = document.getElementById("tc-owner");
    const tcSpam = document.getElementById("tc-spam");
    if (tcType && suggestion.suggested_type_id) tcType.value = String(suggestion.suggested_type_id);
    if (tcPillar) tcPillar.value = suggestion.suggested_pillar_id ? String(suggestion.suggested_pillar_id) : "";
    if (tcOwner) tcOwner.value = suggestion.suggested_owner_user_id ? String(suggestion.suggested_owner_user_id) : "";
    if (tcSpam) tcSpam.checked = Boolean(suggestion.spam_flag);

    const changeDetails = bar.querySelector("details.crm-triage-change");
    if (changeDetails) changeDetails.open = false;
  }

  function updateInquiry(inquiry) {
    if (!inquiry) return;
    const typeEl = document.getElementById("crm-inquiry-type");
    const pillarsEl = document.getElementById("crm-pillars-display");
    const ownerEl = document.getElementById("crm-owner-display");
    const spamBanner = document.getElementById("crm-spam-banner");
    const spamPill = document.getElementById("crm-spam-pill");
    const statusSel = document.getElementById("st");
    const ownerSel = document.getElementById("ow");

    if (typeEl && inquiry.type_name) typeEl.textContent = inquiry.type_name;
    if (pillarsEl && Array.isArray(inquiry.pillars)) {
      pillarsEl.textContent = inquiry.pillars.length ? inquiry.pillars.join(", ") : "None chosen";
    }
    if (ownerEl) {
      ownerEl.textContent = inquiry.owner_first_name ? `${inquiry.owner_first_name} ${inquiry.owner_last_name}` : "Unassigned";
    }
    if (spamBanner) spamBanner.hidden = !inquiry.is_spam;
    if (spamPill) spamPill.hidden = !inquiry.is_spam;
    if (statusSel && inquiry.status_id) statusSel.value = String(inquiry.status_id);
    if (ownerSel) ownerSel.value = inquiry.owner_user_id ? String(inquiry.owner_user_id) : "";
  }

  function updateDraft(draft) {
    if (!draft) return;
    const bodyEl = document.getElementById("r-body");
    const draftIdEl = document.getElementById("r-draft-id");
    const hintEl = document.getElementById("crm-draft-hint");
    if (bodyEl && typeof draft.text === "string") {
      bodyEl.value = draft.text;
      bodyEl.focus();
    }
    if (draftIdEl) draftIdEl.value = draft.draftId ? String(draft.draftId) : "";
    if (hintEl) {
      hintEl.textContent = draft.source === "ai"
        ? "This text is an AI draft (GLM 5). Edit it before sending."
        : "This text is a template reply, not AI. Edit it before sending.";
    }
  }

  document.addEventListener("submit", async (event) => {
    const form = event.target.closest("form[data-crm-ajax]");
    if (!form) return;
    event.preventDefault();

    const kind = form.getAttribute("data-crm-ajax");
    const submitBtn = form.querySelector('button[type="submit"]');
    const originalLabel = submitBtn ? submitBtn.textContent : "";
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = busyLabels[kind] || "Saving...";
    }

    try {
      const body = new URLSearchParams(new FormData(form));
      const res = await fetch(form.action, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "X-Requested-With": "fetch",
        },
        body,
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) {
        showToast((data && data.error) || "Could not save that change. Please try again.", true);
        return;
      }
      updateInquiry(data.inquiry);
      updateSuggestion(data.suggestion);
      updateDraft(data.draft);
      if (data.notice) showToast(data.notice, false);
    } catch {
      showToast("Network error while saving. Please check your connection and try again.", true);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalLabel;
      }
    }
  });
}());
