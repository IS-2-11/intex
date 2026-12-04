// Small progressive enhancement for the inquiry form. The form works without this file: the server
// checks every rule again. This only hides fields that don't apply, so the form is shorter.
(function () {
  var form = document.querySelector("form[data-types]");
  if (!form) return;

  var slugs = {};
  try { slugs = JSON.parse(form.getAttribute("data-types")); } catch (e) { /* ignore */ }

  var typeSelect = form.querySelector("#f-inquiry_type");
  var individual = form.querySelector("#f-individual");
  var orgFields = form.querySelectorAll("[data-for-organization]");
  var orgLabel = form.querySelector("[data-org-label]");

  function currentSlug() {
    return slugs[typeSelect.value] || "";
  }

  function update() {
    var slug = currentSlug();
    var orgRequired = slug === "university" || slug === "business";
    // Universities and businesses are always organizations, so the "individual" box is not offered.
    individual.closest("[data-inquiry-field]").hidden = orgRequired;
    if (orgRequired) individual.checked = false;
    orgFields.forEach(function (field) { field.hidden = individual.checked; });
    if (orgLabel) orgLabel.textContent = slug === "university" ? "University" : "Organization";

    form.querySelectorAll("[data-only-for]").forEach(function (el) {
      var show = el.getAttribute("data-only-for").split(" ").indexOf(slug) !== -1;
      el.hidden = !show;
    });
  }

  typeSelect.addEventListener("change", update);
  individual.addEventListener("change", update);
  update();

  // After a failed send, move keyboard and screen-reader focus to the list of problems.
  var summary = document.getElementById("error-summary");
  if (summary) summary.focus();
})();
