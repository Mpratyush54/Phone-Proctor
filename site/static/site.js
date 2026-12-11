// Invigil public site: small, dependency-free interactions.
// Every feature degrades to plain, readable content without JavaScript,
// and motion stops when the visitor asks for reduced motion.
(function () {
  "use strict";
  var reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* Header shadow and reading progress */
  var header = $(".site-header");
  var bar = $(".progress");
  var ticking = false;
  function onScroll() {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(function () {
      ticking = false;
      var y = window.scrollY;
      if (header) header.classList.toggle("is-scrolled", y > 8);
      if (bar) {
        var max = document.documentElement.scrollHeight - window.innerHeight;
        bar.style.setProperty("--p", max > 0 ? Math.min(1, y / max).toFixed(4) : 0);
      }
      fillSteps();
    });
  }
  window.addEventListener("scroll", onScroll, { passive: true });
  window.addEventListener("resize", onScroll, { passive: true });

  /* Phone menu */
  var menuBtn = $(".menu-btn");
  var menu = $("#mobile-nav");
  function setMenu(open) {
    if (!menuBtn || !menu) return;
    menuBtn.setAttribute("aria-expanded", String(open));
    menu.hidden = !open;
  }
  if (menuBtn && menu) {
    menuBtn.addEventListener("click", function () { setMenu(menuBtn.getAttribute("aria-expanded") !== "true"); });
    $$("a", menu).forEach(function (a) { a.addEventListener("click", function () { setMenu(false); }); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !menu.hidden) { setMenu(false); menuBtn.focus(); } });
    window.matchMedia("(min-width: 901px)").addEventListener("change", function (m) { if (m.matches) setMenu(false); });
  }

  /* Reveal on scroll, with a small stagger inside each group */
  var revealables = $$(".reveal");
  if ("IntersectionObserver" in window && !reduce) {
    var groups = new Map();
    revealables.forEach(function (el) {
      var key = el.parentElement;
      var i = groups.get(key) || 0;
      groups.set(key, i + 1);
      el.style.setProperty("--d", Math.min(i, 4) * 0.07 + "s");
    });
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add("in"); io.unobserve(en.target); } });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    revealables.forEach(function (el) { io.observe(el); });
  } else {
    revealables.forEach(function (el) { el.classList.add("in"); });
  }

  /* How it works: steps light up as they cross the middle of the screen; the line fills with scroll */
  var stepsEl = $(".js-steps");
  var steps = stepsEl ? $$(".step", stepsEl) : [];
  function fillSteps() {
    if (!stepsEl) return;
    var r = stepsEl.getBoundingClientRect();
    var vh = window.innerHeight;
    var p = (vh * 0.62 - r.top) / Math.max(1, r.height);
    p = Math.max(0, Math.min(1, p));
    stepsEl.style.setProperty("--fill", reduce ? 1 : p.toFixed(3));
    steps.forEach(function (s) {
      var b = s.getBoundingClientRect();
      s.classList.toggle("is-on", reduce || b.top < vh * 0.72);
    });
  }

  /* Tabs: ARIA tablist with arrow keys; the product tour advances by itself until touched */
  $$("[data-tabs]").forEach(function (root) {
    var tabs = $$('[role="tab"]', root);
    var autoplay = parseInt(root.getAttribute("data-autoplay") || "0", 10);
    var timer = null, stopped = reduce || !autoplay, visible = false;
    function select(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        var panel = document.getElementById(t.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
        var b = $(".tab-bar", t);
        if (b) b.classList.remove("run");
      });
      if (focus) tab.focus();
      var row = tab.parentElement;
      if (row && row.scrollWidth > row.clientWidth) {
        row.scrollTo({ left: tab.offsetLeft - 16, behavior: reduce ? "auto" : "smooth" });
      }
      schedule();
    }
    function current() { return tabs.filter(function (t) { return t.getAttribute("aria-selected") === "true"; })[0] || tabs[0]; }
    function schedule() {
      clearTimeout(timer);
      if (stopped || !visible) return;
      var b = $(".tab-bar", current());
      if (b) { b.style.setProperty("--dur", autoplay + "ms"); void b.offsetWidth; b.classList.add("run"); }
      timer = setTimeout(function () { select(tabs[(tabs.indexOf(current()) + 1) % tabs.length], false); }, autoplay);
    }
    function stop() { stopped = true; clearTimeout(timer); $$(".tab-bar", root).forEach(function (b) { b.classList.remove("run"); }); }
    tabs.forEach(function (t, i) {
      t.addEventListener("click", function () { stop(); select(t, false); });
      t.addEventListener("keydown", function (e) {
        var n = null;
        if (e.key === "ArrowRight") n = tabs[(i + 1) % tabs.length];
        else if (e.key === "ArrowLeft") n = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === "Home") n = tabs[0];
        else if (e.key === "End") n = tabs[tabs.length - 1];
        if (n) { e.preventDefault(); stop(); select(n, true); }
      });
    });
    if (autoplay && !reduce) {
      root.addEventListener("pointerdown", stop);
      root.addEventListener("focusin", stop);
      if ("IntersectionObserver" in window) {
        new IntersectionObserver(function (en) { visible = en[0].isIntersecting; if (visible) schedule(); else clearTimeout(timer); }, { threshold: 0.35 }).observe(root);
      }
    }
  });

  /* Screenshots open full size in a dialog */
  var box = $(".lightbox");
  if (box && typeof box.showModal === "function") {
    var boxImg = $("img", box);
    var opener = null;
    $$("[data-zoom]").forEach(function (b) {
      b.addEventListener("click", function () {
        opener = b;
        var img = $("img", b);
        boxImg.src = b.getAttribute("data-zoom");
        boxImg.alt = img ? img.alt : "";
        box.showModal();
      });
    });
    box.addEventListener("click", function (e) { if (e.target === box) box.close(); });
    box.addEventListener("close", function () { if (opener) opener.focus(); });
  } else {
    $$("[data-zoom]").forEach(function (b) { b.addEventListener("click", function () { window.open(b.getAttribute("data-zoom"), "_blank", "noopener"); }); });
  }

  /* Numbers count up once, when they come into view */
  var counters = $$("[data-count]");
  function countUp(el) {
    var end = parseInt(el.getAttribute("data-count"), 10), t0 = null, dur = 1200;
    function step(t) {
      if (!t0) t0 = t;
      var k = Math.min(1, (t - t0) / dur);
      var v = Math.round(end * (1 - Math.pow(1 - k, 3)));
      el.textContent = v.toLocaleString("en-IN");
      if (k < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
  if (counters.length && "IntersectionObserver" in window && !reduce) {
    var cio = new IntersectionObserver(function (en) {
      en.forEach(function (e) { if (e.isIntersecting) { countUp(e.target); cio.unobserve(e.target); } });
    }, { threshold: 0.6 });
    counters.forEach(function (c) { c.textContent = "0"; cio.observe(c); });
  }

  /* Swipe rows of fact cards get dots on phones */
  $$("[data-carousel]").forEach(function (row) {
    var dots = row.parentElement ? $(".dots", row.parentElement) : null;
    if (!dots) return;
    var cards = $$(".card", row);
    cards.forEach(function (c, i) {
      var d = document.createElement("button");
      d.type = "button";
      d.tabIndex = -1;
      d.setAttribute("aria-label", "Card " + (i + 1));
      d.addEventListener("click", function () { row.scrollTo({ left: c.offsetLeft - row.offsetLeft - (row.clientWidth - c.clientWidth) / 2, behavior: "smooth" }); });
      dots.appendChild(d);
    });
    var ds = $$("button", dots);
    function mark() {
      var mid = row.scrollLeft + row.clientWidth / 2, best = 0, bd = Infinity;
      cards.forEach(function (c, i) { var cm = c.offsetLeft - row.offsetLeft + c.clientWidth / 2; var dd = Math.abs(cm - mid); if (dd < bd) { bd = dd; best = i; } });
      ds.forEach(function (d, i) { d.classList.toggle("on", i === best); });
    }
    row.addEventListener("scroll", function () { requestAnimationFrame(mark); }, { passive: true });
    mark();
  });

  /* Facts ribbon: duplicate the items so the marquee loops without a gap */
  var track = $(".ribbon-track");
  if (track && !reduce) {
    $$("li", track).forEach(function (li) { var c = li.cloneNode(true); c.setAttribute("aria-hidden", "true"); track.appendChild(c); });
  }

  /* The animated live desk (an illustration; names are fictional) */
  var desk = $(".desk");
  if (desk) {
    var tiles = $$(".tile", desk);
    var feed = $(".js-feed", desk);
    var openEl = $(".js-open", desk);
    var clockEl = $(".js-clock", desk);
    var FLAGS = [
      { s: "high", c: "h", label: "High", why: "More than one face, room view" },
      { s: "med", c: "m", label: "Medium", why: "Exam page not in view" },
      { s: "med", c: "m", label: "Medium", why: "Laptop disconnected, clock stopped" },
      { s: "low", c: "l", label: "Low", why: "Speech detected" },
      { s: "med", c: "m", label: "Medium", why: "Desk view moved" },
      { s: "high", c: "h", label: "High", why: "Second display reported" }
    ];
    var secs = 1 * 3600 + 12 * 60 + 40;
    var minute = 14 * 60 + 17; // 2:17 pm, the clock on the feed
    var open = 0, k = 0, deskVisible = true;
    function fmt(n) { return (n < 10 ? "0" : "") + n; }
    function clock() { if (clockEl) clockEl.textContent = fmt(Math.floor(secs / 3600)) + ":" + fmt(Math.floor(secs / 60) % 60) + ":" + fmt(secs % 60); }
    function when() { var h = Math.floor(minute / 60), m = minute % 60; return ((h + 11) % 12 + 1) + ":" + fmt(m) + (h < 12 ? " am" : " pm"); }
    function visibleTiles() { return tiles.filter(function (t) { return t.offsetParent !== null; }); }
    function addFeed(cls, title, text) {
      if (!feed) return;
      var empty = $(".feed-empty", feed);
      if (empty) empty.remove();
      var li = document.createElement("li");
      li.className = cls;
      var b = document.createElement("b");
      b.textContent = title;
      var span = document.createElement("span");
      span.textContent = text + " ";
      var t = document.createElement("span");
      t.className = "t";
      t.textContent = when();
      span.appendChild(t);
      li.appendChild(b);
      li.appendChild(span);
      feed.insertBefore(li, feed.firstChild);
      while (feed.children.length > 4) feed.removeChild(feed.lastChild);
    }
    function setOpen(n) { open = Math.max(0, n); if (openEl) openEl.textContent = open; }
    function name(t) { return $(".tile-head span", t).textContent; }
    function flag(t, f) {
      t.classList.remove("is-cleared", "sev-high", "sev-med", "sev-low", "is-new");
      void t.offsetWidth;
      t.classList.add("is-flagged", "sev-" + f.s, "is-new");
      $(".tile-flag", t).textContent = f.label + " · " + f.why;
      t.dataset.flagged = "1";
      setOpen(open + 1);
      addFeed(f.c, name(t) + " · " + f.label, f.why + ".");
    }
    function resolve(t) {
      var keep = Math.random() < 0.3;
      t.classList.remove("sev-high", "sev-med", "sev-low", "is-new");
      if (keep) {
        t.classList.add("sev-med");
        $(".tile-flag", t).textContent = "Kept for review · clip saved";
        addFeed("m", name(t) + " · Kept", "An invigilator kept the flag for a second reviewer.");
      } else {
        t.classList.add("is-cleared");
        $(".tile-flag", t).textContent = "Cleared by an invigilator";
        addFeed("ok", name(t) + " · Cleared", "An invigilator looked at the clip and cleared it.");
      }
      setOpen(open - 1);
      setTimeout(function () {
        t.classList.remove("is-flagged", "is-cleared", "sev-med");
        delete t.dataset.flagged;
      }, 2600);
    }
    function tick() {
      var vis = visibleTiles();
      var flagged = vis.filter(function (t) { return t.dataset.flagged; });
      if (flagged.length && (flagged.length >= 2 || Math.random() < 0.45)) {
        resolve(flagged[0]);
      } else {
        var free = vis.filter(function (t) { return !t.dataset.flagged; });
        if (free.length) flag(free[Math.floor(Math.random() * free.length)], FLAGS[k++ % FLAGS.length]);
      }
      minute += 1 + Math.floor(Math.random() * 3);
    }
    if (reduce) {
      // A still frame: two flags on screen, nothing moving.
      flag(tiles[0], FLAGS[0]);
      flag(tiles[1], FLAGS[1]);
    } else {
      if ("IntersectionObserver" in window) {
        new IntersectionObserver(function (en) { deskVisible = en[0].isIntersecting; }).observe(desk);
      }
      setTimeout(function () { flag(tiles[0], FLAGS[0]); }, 900);
      setInterval(function () { if (deskVisible && !document.hidden) tick(); }, 2600);
      setInterval(function () { if (!document.hidden && secs > 0) { secs--; clock(); } }, 1000);
    }
    clock();
  }

  onScroll();
})();
