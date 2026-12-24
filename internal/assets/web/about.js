// BeamShare product page: the phone menu, the held "routes" section, the pause
// button on the hero's transfer and the copy buttons. The page reads whole
// without any of it.
(function () {
  'use strict';

  var reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  var wide = window.matchMedia('(min-width: 1024px) and (min-height: 700px)');

  // ── Phone menu ──
  var nav = document.querySelector('.nav');
  var toggle = nav.querySelector('.nav__toggle');
  function setMenu(open) {
    nav.classList.toggle('is-open', open);
    document.body.classList.toggle('is-locked', open);
    toggle.setAttribute('aria-expanded', String(open));
  }
  toggle.addEventListener('click', function () { setMenu(!nav.classList.contains('is-open')); });
  nav.addEventListener('click', function (e) { if (e.target.closest('a')) setMenu(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && nav.classList.contains('is-open')) { setMenu(false); toggle.focus(); }
  });
  window.matchMedia('(min-width: 1024px)').addEventListener('change', function () { setMenu(false); });

  // ── Hero transfer: a pause button, and no work while off screen ──
  var loop = document.querySelector('.loop');
  var pause = loop.querySelector('.loop-pause');
  var stopped = false;
  var visible = true;
  function syncLoop() { loop.classList.toggle('is-paused', stopped || !visible); }
  pause.hidden = false;
  pause.addEventListener('click', function () {
    stopped = !stopped;
    pause.setAttribute('aria-label', stopped ? 'Play the animation' : 'Pause the animation');
    syncLoop();
  });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      visible = entries[entries.length - 1].isIntersecting;
      syncLoop();
    }).observe(loop);
  }

  // ── Routes: on a wide screen the section holds for one extra screen of
  //    scroll while the three routes take turns in one frame ──
  var routes = document.querySelector('.routes');
  var frame = routes.querySelector('.routes__frame');
  var steps = Array.prototype.slice.call(routes.querySelectorAll('.route'));
  var pics = steps.map(function (s) { return s.querySelector('.route__pic'); });
  var live = false;
  var current = -1;
  var queued = false;

  function show(i) {
    if (i === current) return;
    current = i;
    steps.forEach(function (s, n) { s.classList.toggle('is-on', n === i); });
    pics.forEach(function (p, n) { p.classList.toggle('is-on', n === i); });
  }
  function follow() {
    queued = false;
    if (!live) return;
    var r = routes.getBoundingClientRect();
    var p = Math.min(1, Math.max(0, -r.top / Math.max(1, r.height - window.innerHeight)));
    show(Math.min(steps.length - 1, Math.floor(p * steps.length)));
  }
  function onScroll() { if (!queued) { queued = true; requestAnimationFrame(follow); } }
  function syncRoutes() {
    var want = wide.matches && !reduced.matches;
    if (want === live) return;
    live = want;
    routes.classList.toggle('is-live', live);
    pics.forEach(function (p, n) { (live ? frame : steps[n]).appendChild(p); });
    current = -1;
    if (live) follow();
  }
  syncRoutes();
  wide.addEventListener('change', syncRoutes);
  reduced.addEventListener('change', syncRoutes);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);

  // ── Copy buttons (the clipboard needs https or localhost) ──
  document.querySelectorAll('[data-copy]').forEach(function (btn) {
    if (!navigator.clipboard) return;
    btn.hidden = false;
    btn.addEventListener('click', function () {
      navigator.clipboard.writeText(document.getElementById(btn.dataset.copy).textContent.trim()).then(function () {
        btn.textContent = 'Copied';
        setTimeout(function () { btn.textContent = 'Copy'; }, 1800);
      }, function () {});
    });
  });
})();
