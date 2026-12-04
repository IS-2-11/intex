// Records & lists > a story or business edit form: "Story photo" / "Business photo" box.
// Picking a file resizes it IN THE BROWSER (at most 2560 px on the long edge, WebP, quality 0.78; the
// same settings as the Site editor in public/js/site-editor.js) so a phone photo of several MB goes up
// as a few hundred KB over slow connections. Then it is sent with the alt text to
// POST /admin/record-photos/<kind>/<id> (src/routes/recordPhotos.js), CSRF token in a header.
// "Remove photo" calls .../remove. Without JavaScript the box does nothing; the record form still works.
(function () {
  "use strict";
  var MAX_EDGE = 2560;

  // Same resize as site-editor.js. HEIC works only where the browser itself can open HEIC (Safari).
  function toWebp(file) {
    return createImageBitmap(file).then(function (bmp) {
      var scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
      var c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (resolve, reject) {
        c.toBlob(function (b) { b && b.type === "image/webp" ? resolve(b) : reject(new Error("This browser can't make WebP photos. Try Chrome, Edge or Firefox.")); }, "image/webp", 0.78);
      });
    }, function () { throw new Error("This photo could not be opened. Try a JPG or PNG photo."); });
  }

  document.querySelectorAll("[data-record-photo]").forEach(function (box) {
    var file = box.querySelector('input[type="file"]');
    var alt = box.querySelector('input[type="text"]');
    var status = box.querySelector(".record-photo__status");
    var preview = box.querySelector(".record-photo__preview");
    var img = preview.querySelector("img");
    var altShown = preview.querySelector(".record-photo__alt");
    var removeBtn = box.querySelector(".record-photo__remove");
    var say = function (text) { status.textContent = text; };

    function send(url, body, extraHeaders) {
      var headers = { "x-csrf-token": box.dataset.csrf };
      Object.keys(extraHeaders || {}).forEach(function (k) { headers[k] = extraHeaders[k]; });
      return fetch(url, { method: "POST", credentials: "same-origin", headers: headers, body: body }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work. Try again."); return j; });
      });
    }

    file.addEventListener("change", function () {
      var f = file.files && file.files[0];
      if (!f) return;
      // Alt text first: the server refuses a photo without it, so ask before doing the slow resize.
      if (!alt.value.trim()) { say("Add a short description of the photo (alt text) first, then choose the photo again."); file.value = ""; alt.focus(); return; }
      say("Resizing and uploading...");
      file.disabled = true;
      toWebp(f).then(function (blob) {
        // Headers must be plain ASCII, so the alt text is URL-encoded (the server decodes it).
        return send(box.dataset.url, blob, { "Content-Type": "image/webp", "x-photo-alt": encodeURIComponent(alt.value.trim()) });
      }).then(function (j) {
        img.src = j.url;
        img.alt = j.alt;
        if (j.width && j.height) { img.width = j.width; img.height = j.height; }
        altShown.textContent = j.alt;
        preview.hidden = false;
        removeBtn.hidden = false;
        say("Photo saved. It is on the public page now (if this record is published).");
      }).catch(function (err) { say(err.message); })
        .then(function () { file.disabled = false; file.value = ""; });
    });

    removeBtn.addEventListener("click", function () {
      if (!window.confirm("Remove this photo from the public page?")) return;
      say("Removing...");
      send(box.dataset.url + "/remove", null).then(function () {
        preview.hidden = true;
        removeBtn.hidden = true;
        img.removeAttribute("src");
        say("Photo removed.");
      }).catch(function (err) { say(err.message); });
    });
  });
})();
