// Records & lists > Accountability documents: "Choose PDF to upload".
// Sends the chosen PDF to POST /admin/documents/upload (src/routes/documentFiles.js) as soon as it is
// picked, then puts the stored file's path (/files/<uuid>.pdf) in the File box. The record itself is
// saved by the form's normal Save button. Without JavaScript the File box still takes an HTTPS link.
(function () {
  "use strict";
  const MAX_BYTES = 20 * 1024 * 1024;

  document.querySelectorAll("[data-doc-upload]").forEach((box) => {
    const input = box.querySelector('input[type="file"]');
    const status = box.querySelector(".doc-upload__status");
    const target = document.getElementById(box.dataset.target);
    if (!input || !status || !target) return;
    const form = box.closest("form");
    const save = form && form.querySelector('button[type="submit"]');

    const say = (text, isError) => {
      status.textContent = text;
      status.classList.toggle("doc-upload__status--error", Boolean(isError));
    };

    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return say("Choose a PDF file.", true);
      if (file.size > MAX_BYTES) return say("The PDF is too big. The limit is 20 MB.", true);
      say(`Uploading ${file.name}...`);
      if (save) save.disabled = true;
      try {
        const res = await fetch("/admin/documents/upload", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/pdf", "X-CSRF-Token": box.dataset.csrf },
          body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.path) throw new Error(data.error || "The upload did not work. Try again.");
        target.value = data.path;
        // Fill an empty title from the file name, as a starting point.
        const title = form && form.querySelector('input[name="title"]');
        if (title && !title.value.trim()) title.value = file.name.replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").trim();
        say(`Uploaded ${file.name}. Click "${save ? save.textContent.trim() : "Save"}" to keep it.`);
      } catch (err) {
        say(err.message, true);
      } finally {
        if (save) save.disabled = false;
        input.value = "";
      }
    });
  });
})();
