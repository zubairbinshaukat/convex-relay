// Applies the saved theme before first paint. Kept as a separate file so the page needs no inline script (CSP: self only).
(function () {
  try {
    var t = localStorage.getItem("relay.theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {}
})();
