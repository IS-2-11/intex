// Story editor: filter the consent checkboxes by the person's name (src/views/admin/data-table.ejs).
// Only hides labels on screen; ticked people always stay visible so nobody is unlinked by accident.
(function () {
  "use strict";
  var input = document.querySelector("[data-consent-filter]");
  if (!input) return;
  var status = document.getElementById("consent-filter-status");
  var labels = Array.prototype.slice.call(input.closest("fieldset").querySelectorAll("label[data-consent-name]"));
  function apply() {
    var words = input.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    var shown = 0;
    labels.forEach(function (label) {
      var name = label.getAttribute("data-consent-name");
      var ticked = label.querySelector("input").checked;
      var match = words.every(function (w) { return name.indexOf(w) !== -1; });
      label.hidden = !(match || ticked);
      if (!label.hidden) shown++;
    });
    status.textContent = words.length ? shown + " of " + labels.length + " people shown" : "";
  }
  input.addEventListener("input", apply);
  // Enter in the search box must not submit the story form.
  input.addEventListener("keydown", function (e) { if (e.key === "Enter") e.preventDefault(); });
})();
