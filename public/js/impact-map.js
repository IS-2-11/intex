// W-09 impact map: progressive enhancement for /impact (src/views/public/impact.ejs).
// The server already renders every place as an accessible list. This script reads each list item's
// data-lat / data-lng and draws a Leaflet map with one circle marker per place; a marker's popup is
// a copy of that list item, so the map never shows anything the list doesn't.
// Why circle markers: they are drawn as SVG, so no marker images are downloaded (slow connections).
// Why referrerPolicy: our security headers send no Referer by default, but the OpenStreetMap tile
// servers' usage policy asks for one; this sends only our site's origin, never the full URL.
(function () {
  "use strict";

  var mapEl = document.getElementById("impact-map");
  if (!mapEl || typeof window.L === "undefined") return; // no Leaflet: the list is still there

  var items = Array.prototype.slice.call(document.querySelectorAll(".impact-place[data-lat][data-lng]"));
  if (!items.length) return;

  mapEl.hidden = false;
  var L = window.L;
  // Default view: the whole Solomon Islands. scrollWheelZoom off so the page still scrolls.
  var map = L.map(mapEl, { scrollWheelZoom: false }).setView([-9.0, 160.0], 6);

  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 13, // matches the ~1 km rounding: zooming further would only suggest false precision
    referrerPolicy: "strict-origin-when-cross-origin",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
  }).addTo(map);

  var bounds = [];
  items.forEach(function (item) {
    var lat = Number(item.getAttribute("data-lat"));
    var lng = Number(item.getAttribute("data-lng"));
    if (!isFinite(lat) || !isFinite(lng)) return;

    // Popup content is a DOM clone of the server-rendered (already escaped) list item.
    var popup = document.createElement("div");
    popup.className = "impact-popup";
    var article = item.querySelector("article");
    if (article) popup.appendChild(article.cloneNode(true));

    var title = item.querySelector(".impact-place__title");
    L.circleMarker([lat, lng], {
      radius: 9,
      color: "#082e47",
      weight: 2,
      fillColor: "#04bdb4",
      fillOpacity: 0.85,
    })
      .bindPopup(popup, { maxWidth: 280 })
      .bindTooltip(title ? title.textContent : "")
      .addTo(map);
    bounds.push([lat, lng]);
  });

  if (bounds.length > 1) map.fitBounds(bounds, { padding: [30, 30], maxZoom: 10 });
  else if (bounds.length === 1) map.setView(bounds[0], 10);
})();
