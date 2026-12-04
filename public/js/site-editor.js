// On-page site editor (admins, /any-page?edit=1). Loaded only in edit mode (layouts/main.ejs).
// Every editable spot is <span class="se-block" data-se-key="..." data-se-original="...">.
// Text is saved as plain text with **bold** and [link](url) marks (src/services/siteText.js renders it).
(function () {
  "use strict";
  var bar = document.getElementById("se-bar");
  if (!bar) return;
  var form = document.getElementById("se-form");
  var changesInput = document.getElementById("se-changes");
  var countEl = document.getElementById("se-count");
  var csrf = form.querySelector('input[name="_csrf"]').value;
  var blocks = Array.prototype.slice.call(document.querySelectorAll(".se-block"));
  var dirty = false;
  var submitting = false;

  // DOM -> markup. Bold becomes **text**, links [text](url), line breaks \n. Everything else is plain text.
  function serialize(node) {
    var out = "";
    node.childNodes.forEach(function (n) {
      if (n.nodeType === 3) { out += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      var tag = n.tagName;
      if (tag === "BR") { out += "\n"; return; }
      var inner = serialize(n);
      if (tag === "B" || tag === "STRONG") { out += inner.trim() ? "**" + inner + "**" : inner; return; }
      if (tag === "A") { var href = n.getAttribute("href") || ""; out += href ? "[" + inner + "](" + href + ")" : inner; return; }
      if (tag === "DIV" || tag === "P") { out += (out && !/\n$/.test(out) ? "\n" : "") + inner; return; }
      out += inner;
    });
    return out;
  }
  var clean = function (s) { return s.replace(/ /g, " ").replace(/\*\*\*\*/g, "").trim(); };

  function changed() {
    var map = {};
    blocks.forEach(function (el) {
      var now = clean(serialize(el));
      if (now !== el.getAttribute("data-se-original").trim()) map[el.getAttribute("data-se-key")] = now;
    });
    return map;
  }

  function refresh() {
    var n = 0;
    blocks.forEach(function (el) {
      var isChanged = clean(serialize(el)) !== el.getAttribute("data-se-original").trim();
      el.classList.toggle("se-changed", isChanged);
      if (isChanged) n++;
    });
    dirty = n > 0;
    countEl.textContent = n === 0 ? "No unsaved changes" : n === 1 ? "1 unsaved change" : n + " unsaved changes";
    document.getElementById("se-save").disabled = n === 0;
  }

  function prepareBlock(el) {
    el.setAttribute("contenteditable", "true");
    el.setAttribute("spellcheck", "true");
    el.setAttribute("role", "textbox");
    el.setAttribute("aria-label", "Editable text");
    el.addEventListener("input", refresh);
    el.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); document.execCommand("insertLineBreak"); }
    });
    // Paste as plain text so formatting from Word or a web page doesn't come along.
    el.addEventListener("paste", function (e) {
      e.preventDefault();
      var text = (e.clipboardData || window.clipboardData).getData("text/plain");
      document.execCommand("insertText", false, text);
    });
  }
  blocks.forEach(prepareBlock);

  // Each addition has its own key, so concurrent drafts don't overwrite someone else's paragraph.
  var previousAddedAt = 0;
  function addText() {
    var area = document.querySelector("[data-se-extra]");
    if (!area) return;
    var paragraph = document.createElement("p");
    var block = document.createElement("span");
    var addedAt = Math.max(Date.now(), previousAddedAt + 1);
    previousAddedAt = addedAt;
    var unique = Array.from(crypto.getRandomValues(new Uint32Array(2)), function (v) { return v.toString(36); }).join("-");
    block.className = "se-block se-block--new";
    block.setAttribute("data-se-key", area.dataset.seExtra + "p-" + addedAt + "-" + unique);
    block.setAttribute("data-se-original", "");
    paragraph.appendChild(block);
    area.hidden = false;
    area.appendChild(paragraph);
    blocks.push(block);
    prepareBlock(block);
    block.focus();
    block.scrollIntoView({ block: "center" });
  }

  // Only editor navigation links can leave edit mode or switch to another editable page.
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a");
    if (a && !bar.contains(a) && !a.closest(".se-panel") && !a.hasAttribute("data-se-navigation")) e.preventDefault();
  }, true);

  function insideBlock() {
    var sel = window.getSelection();
    if (!sel.rangeCount) return null;
    var n = sel.anchorNode;
    while (n && n !== document.body) { if (n.classList && n.classList.contains("se-block")) return n; n = n.parentNode; }
    return null;
  }
  // Keep the text selection when a toolbar button is pressed.
  bar.addEventListener("mousedown", function (e) { if (e.target.closest("[data-se-cmd]")) e.preventDefault(); });

  bar.addEventListener("click", function (e) {
    var btn = e.target.closest("[data-se-cmd]");
    if (!btn) return;
    var cmd = btn.getAttribute("data-se-cmd");
    if (cmd === "add-text") { addText(); return; }
    if (cmd === "photos") { togglePanel(); return; }
    if (!insideBlock()) { flash("First click into the text you want to change, then select the words."); return; }
    if (cmd === "bold") document.execCommand("bold");
    if (cmd === "unlink") document.execCommand("unlink");
    if (cmd === "link") {
      if (window.getSelection().isCollapsed) { flash("Select the words that should become a link first."); return; }
      var url = window.prompt("Link address (for example https://example.org, or /contact for a page on this site):", "https://");
      if (!url) return;
      url = url.trim();
      if (!/^(https?:\/\/\S+|mailto:\S+|\/(?!\/)\S*)$/i.test(url)) { flash("That link must start with https://, mailto: or /"); return; }
      document.execCommand("createLink", false, url);
    }
    refresh();
  });

  function flash(msg) {
    var el = document.getElementById("se-msg");
    el.textContent = msg;
    el.hidden = false;
  }

  form.addEventListener("submit", function (e) {
    var map = changed();
    if (!Object.keys(map).length) { e.preventDefault(); return; }
    for (var k in map) if (!map[k]) { e.preventDefault(); flash("A text spot can't be empty. Type some text or undo the change."); return; }
    changesInput.value = JSON.stringify(map);
    var originals = {};
    blocks.forEach(function (el) { var k = el.getAttribute("data-se-key"); if (k in map) originals[k] = el.getAttribute("data-se-original"); });
    document.getElementById("se-originals").value = JSON.stringify(originals);
    submitting = true;
  });
  window.addEventListener("beforeunload", function (e) {
    if (dirty && !submitting) { e.preventDefault(); e.returnValue = ""; }
  });

  // ---- Photos -------------------------------------------------------------------------------
  var panel = document.getElementById("se-panel");
  function togglePanel() {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) buildPanel();
  }
  function buildPanel() {
    var list = panel.querySelector("ul");
    list.textContent = "";
    var seen = {};
    document.querySelectorAll("img[data-se-img]").forEach(function (img) {
      var key = img.getAttribute("data-se-img");
      if (seen[key]) return;
      seen[key] = true;
      var li = document.createElement("li");
      var thumb = document.createElement("img");
      thumb.src = img.currentSrc || img.src;
      thumb.alt = "";
      var label = document.createElement("label");
      label.textContent = img.getAttribute("data-se-label") || key;
      var input = document.createElement("input");
      input.type = "file";
      input.accept = "image/jpeg,image/png,image/webp";
      input.addEventListener("change", function () { if (input.files[0]) upload(key, input.files[0], thumb, li); });
      label.appendChild(input);
      li.appendChild(thumb);
      li.appendChild(label);
      list.appendChild(li);
    });
    if (!list.children.length) {
      var none = document.createElement("li");
      none.textContent = "This page has no photos you can change.";
      list.appendChild(none);
    }
  }

  // Resize to at most 2560 px on the long edge and save as WebP (about 300 to 500 KB) in the browser.
  function toWebp(file) {
    return createImageBitmap(file).then(function (bmp) {
      var scale = Math.min(1, 2560 / Math.max(bmp.width, bmp.height));
      var c = document.createElement("canvas");
      c.width = Math.round(bmp.width * scale);
      c.height = Math.round(bmp.height * scale);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return new Promise(function (resolve, reject) {
        c.toBlob(function (b) { b && b.type === "image/webp" ? resolve(b) : reject(new Error("This browser can't make WebP photos. Try Chrome, Edge or Firefox.")); }, "image/webp", 0.78);
      });
    });
  }

  function upload(key, file, thumb, li) {
    var status = li.querySelector(".se-status") || li.appendChild(document.createElement("p"));
    status.className = "se-status";
    status.textContent = "Uploading...";
    toWebp(file).then(function (blob) {
      return fetch("/admin/site-editor/image/" + encodeURIComponent(key), {
        method: "POST", credentials: "same-origin", headers: { "Content-Type": "image/webp", "x-csrf-token": csrf }, body: blob,
      });
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || "Upload failed."); return j; });
    }).then(function (j) {
      thumb.src = j.url;
      document.querySelectorAll('img[data-se-img="' + key + '"]').forEach(function (img) {
        img.src = j.url;
        var pic = img.closest("picture");
        if (pic) pic.querySelectorAll("source").forEach(function (s) { s.remove(); });
      });
      status.textContent = "Saved as a draft. It goes live after another admin approves it.";
    }).catch(function (err) { status.textContent = err.message; });
  }

  refresh();
})();
