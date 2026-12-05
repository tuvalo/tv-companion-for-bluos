/**
 * @fileoverview Interactive web demo bootstrap for GitHub Pages and `/demo.html`.
 *
 * Responsibilities:
 * - Marks `document.body` with `is-web-demo` so LAN/webOS-only settings stay hidden.
 * - Ensures Demo Mode (`MockBluOS`) starts active immediately without a setup modal.
 * - Wires the dismissible `#demo-tour-banner` with `sessionStorage` persistence.
 *
 * Dependencies: `BluOSTV.Config` (`js/config.js`), loaded before `js/app.js`.
 * Exports: `window.BluOSTV.DemoBootstrap` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  var INIT_FLAG_KEY = 'bluos_web_demo_initialized_v1';
  var TOUR_DISMISSED_KEY = 'bluos_demo_tour_dismissed_v1';

  function getSessionStorage(override) {
    if (override && typeof override.getItem === 'function' && typeof override.setItem === 'function') {
      return override;
    }
    try {
      if (root && root.sessionStorage && typeof root.sessionStorage.getItem === 'function') {
        return root.sessionStorage;
      }
    } catch (_err) {
      // sessionStorage may be unavailable in restricted contexts
    }
    return null;
  }

  function applyBodyClass(doc) {
    if (doc && doc.body && doc.body.classList) {
      doc.body.classList.add('is-web-demo');
    }
  }

  function bindTourBanner(doc, sessionStore) {
    if (!doc || typeof doc.getElementById !== 'function') {
      return;
    }
    var banner = doc.getElementById('demo-tour-banner');
    var dismissBtn = doc.getElementById('btn-dismiss-demo-tour');
    if (!banner) {
      return;
    }
    var dismissed = false;
    if (sessionStore) {
      try {
        dismissed = sessionStore.getItem(TOUR_DISMISSED_KEY) === '1';
      } catch (_err) {
        dismissed = false;
      }
    }
    if (dismissed) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    if (dismissBtn && typeof dismissBtn.addEventListener === 'function' && !dismissBtn._demoBound) {
      dismissBtn._demoBound = true;
      dismissBtn.addEventListener('click', function () {
        banner.hidden = true;
        if (sessionStore) {
          try {
            sessionStore.setItem(TOUR_DISMISSED_KEY, '1');
          } catch (_err) {
            // Ignore storage write errors
          }
        }
      });
    }
  }

  function initWebDemo(options) {
    var opts = options || {};
    var doc = opts.document || (typeof document !== 'undefined' ? document : null);
    var cfg = opts.Config || (root.BluOSTV && root.BluOSTV.Config) || null;
    var localStore = opts.storage;
    var sessionStore = getSessionStorage(opts.sessionStorage);

    applyBodyClass(doc);

    if (cfg && typeof cfg.loadSettings === 'function' && typeof cfg.saveSettings === 'function') {
      var current = cfg.loadSettings(localStore);
      var alreadyInitialized = false;
      if (sessionStore) {
        try {
          alreadyInitialized = sessionStore.getItem(INIT_FLAG_KEY) === '1';
        } catch (_err) {
          alreadyInitialized = false;
        }
      }

      var patch = { demo: { enabled: true } };
      if (!alreadyInitialized && !(current && current.demo && current.demo.enabled)) {
        patch.ui = { adaptiveAccentColor: true };
      }
      cfg.saveSettings(patch, localStore);

      if (sessionStore) {
        try {
          sessionStore.setItem(INIT_FLAG_KEY, '1');
        } catch (_err) {
          // Ignore storage write errors
        }
      }
    }

    bindTourBanner(doc, sessionStore);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        initWebDemo();
      });
    } else {
      initWebDemo();
    }
  }

  var DemoBootstrap = {
    INIT_FLAG_KEY: INIT_FLAG_KEY,
    TOUR_DISMISSED_KEY: TOUR_DISMISSED_KEY,
    initWebDemo: initWebDemo
  };

  root.BluOSTV.DemoBootstrap = DemoBootstrap;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = DemoBootstrap;
  }
})(typeof window !== 'undefined' ? window : globalThis);
