// A soft shadow under the sticky header once the page has scrolled.
(function () {
  var header = document.querySelector(".site-header");
  if (!header) return;
  var update = function () { header.classList.toggle("is-scrolled", window.scrollY > 8); };
  window.addEventListener("scroll", update, { passive: true });
  update();
})();
