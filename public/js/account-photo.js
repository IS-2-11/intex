// Account page > Profile photo. Picking a file resizes it IN THE BROWSER to a 512 px square-ish WebP
// (a profile photo never needs more), then sends it to POST /account/photo (src/routes/account.js)
// with the CSRF token in a header, and reloads the page so the menu shows the new photo.
// Without JavaScript the picker does nothing; the rest of the page still works.
(function () {
  "use strict";
  var MAX_EDGE = 512;
  var box = document.querySelector("[data-account-photo]");
  if (!box) return;
  var input = box.querySelector('input[type="file"]');
  var status = box.querySelector(".account-photo__status");
  var say = function (text) { status.textContent = text; };

  function toWebp(file) {
    return createImageBitmap(file).then(function (bmp) {
      var scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
      var c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (resolve, reject) {
        c.toBlob(function (b) { b && b.type === "image/webp" ? resolve(b) : reject(new Error("This browser can't make WebP photos. Try Chrome, Edge or Firefox.")); }, "image/webp", 0.82);
      });
    }, function () { throw new Error("This photo could not be opened. Try a JPG or PNG photo."); });
  }

  input.addEventListener("change", function () {
    var file = input.files && input.files[0];
    if (!file) return;
    say("Uploading...");
    toWebp(file).then(function (blob) {
      return fetch("/account/photo", { method: "POST", credentials: "same-origin", headers: { "content-type": "image/webp", "x-csrf-token": box.dataset.csrf }, body: blob });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "That did not work. Try again."); return j; });
    }).then(function () {
      say("Photo saved.");
      window.location.assign("/account?saved=profile#profile");
    }).catch(function (err) {
      say(err.message);
      input.value = "";
    });
  });
})();
