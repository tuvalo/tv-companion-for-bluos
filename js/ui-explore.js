/**
 * @fileoverview Interactive "Liner Notes Rabbit Hole" stage drawer renderer.
 *
 * Responsibilities:
 * - Renders breadcrumb navigation, `<- Live` one-click exit button, and
 *   track-change notice inside `#explore-header-bar`.
 * - Renders progressive Person (portrait, connection, bio, essential albums,
 *   collaborator links), Track (hybrid track hero + isolated parent album card),
 *   and Album (cover, synopsis, tracklist, clickable key personnel) views inside
 *   `#view-explore`.
 * - Coordinates `#view-explore` visibility cleanly without altering root stage
 *   auto-cycle tab state.
 *
 * Dependencies: `UIManager` (attached via `BluOSTV.UIExplore.attach`).
 * Exports: `window.BluOSTV.UIExplore` / `module.exports`
 */
(function (root) {
  'use strict';

  root.BluOSTV = root.BluOSTV || {};

  function setClassFlag(node, cls, enabled) {
    if (!node || !cls) {
      return;
    }
    if (node.classList && typeof node.classList.toggle === 'function') {
      node.classList.toggle(cls, Boolean(enabled));
      return;
    }
    var parts = String(node.className || '').split(/\s+/).filter(Boolean);
    var idx = parts.indexOf(cls);
    if (enabled && idx === -1) {
      parts.push(cls);
    } else if (!enabled && idx !== -1) {
      parts.splice(idx, 1);
    }
    node.className = parts.join(' ');
  }

  function buildInitialsMonogram(name) {
    var words = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      return '?';
    }
    if (words.length === 1) {
      return words[0].slice(0, 2).toUpperCase();
    }
    return (words[0].charAt(0) + words[words.length - 1].charAt(0)).toUpperCase();
  }

  function splitParagraphs(text) {
    var norm = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!norm) {
      return [];
    }
    return norm.split(/\n+/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  function attach(UIManager, helpers) {
    var h = helpers || {};
    var byId = h.byId;
    var clearElement = h.clearElement;
    var el = h.el;
    var isSafeImageUrl = h.isSafeImageUrl;
    var createSourceBadge = h.createSourceBadge;
    var stripSourcePrefix = h.stripSourcePrefix;
    var formatTime = h.formatTime;

    function toggleExplorePanels(active) {
      var viewPanels = typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
        ? document.querySelectorAll('#stage-views .stage-view')
        : [];
      var explorePanel = byId('view-explore');

      if (active) {
        for (var i = 0; i < viewPanels.length; i += 1) {
          var p = viewPanels[i];
          if (!p) continue;
          var isExp = p === explorePanel || p.getAttribute('data-view') === 'explore';
          if (isExp) {
            setClassFlag(p, 'inactive', false);
            if (typeof p.removeAttribute === 'function') {
              p.removeAttribute('aria-hidden');
              p.removeAttribute('inert');
            }
          } else {
            setClassFlag(p, 'inactive', true);
            if (typeof p.setAttribute === 'function') {
              p.setAttribute('aria-hidden', 'true');
              p.setAttribute('inert', '');
            }
          }
        }
        if (explorePanel && viewPanels.length === 0) {
          setClassFlag(explorePanel, 'inactive', false);
          if (typeof explorePanel.removeAttribute === 'function') {
            explorePanel.removeAttribute('aria-hidden');
            explorePanel.removeAttribute('inert');
          }
        }
        return;
      }

      if (explorePanel) {
        setClassFlag(explorePanel, 'inactive', true);
        if (typeof explorePanel.setAttribute === 'function') {
          explorePanel.setAttribute('aria-hidden', 'true');
          explorePanel.setAttribute('inert', '');
        }
        clearElement(explorePanel);
        explorePanel.scrollTop = 0;
      }
    }

    function renderBreadcrumbs(exploreState, handlers) {
      var headerBar = byId('explore-header-bar');
      var tabsEl = byId('stage-tabs');
      var dotsEl = byId('cycle-dots');
      var crumbsEl = byId('explore-breadcrumbs');
      var trackPillEl = byId('explore-live-track-pill');
      var exitBtn = byId('btn-explore-exit-live');
      var trail = Array.isArray(exploreState && exploreState.trail) ? exploreState.trail : [];
      var active = trail.length > 0;

      if (typeof document !== 'undefined' && document.body) {
        setClassFlag(document.body, 'is-exploring', active);
      }
      if (tabsEl) {
        tabsEl.hidden = active;
      }
      if (dotsEl) {
        dotsEl.hidden = active;
      }
      if (headerBar) {
        headerBar.hidden = !active;
      }
      if (!active) {
        if (crumbsEl) clearElement(crumbsEl);
        if (trackPillEl) {
          trackPillEl.hidden = true;
          trackPillEl.textContent = '';
        }
        return;
      }

      if (exitBtn && !exitBtn._exploreBound) {
        exitBtn._exploreBound = true;
        exitBtn.addEventListener('click', function () {
          if (typeof handlers.onExitExploreToLive === 'function') {
            handlers.onExitExploreToLive();
          }
        });
      }

      if (crumbsEl) {
        clearElement(crumbsEl);
        for (var i = 0; i < trail.length; i += 1) {
          (function (node, idx) {
            if (idx > 0) {
              crumbsEl.appendChild(el('span', 'explore-crumb-sep', '\u203A'));
            }
            var isCurrent = idx === trail.length - 1;
            var btn = el('button', isCurrent ? 'explore-crumb is-current' : 'explore-crumb', node.label || 'Item', 'auto');
            btn.type = 'button';
            if (isCurrent) {
              btn.setAttribute('aria-current', 'step');
            } else {
              btn.addEventListener('click', function () {
                if (typeof handlers.onJumpExploreIndex === 'function') {
                  handlers.onJumpExploreIndex(idx);
                }
              });
            }
            crumbsEl.appendChild(btn);
          })(trail[i], i);
        }
        crumbsEl.appendChild(el('span', 'explore-depth-tag', String(trail.length) + ' / 3'));
      }

      if (trackPillEl) {
        var changed = exploreState.trackChangedInfo;
        if (changed && changed.title) {
          trackPillEl.textContent = 'Now: ' + changed.title;
          trackPillEl.hidden = false;
        } else {
          trackPillEl.textContent = '';
          trackPillEl.hidden = true;
        }
      }
    }

    function renderPersonBody(panel, data, handlers) {
      var wrap = el('div', 'explore-content');

      var hero = el('div', 'explore-hero');
      var avatar = el('div', 'explore-avatar');
      if (isSafeImageUrl(data.thumbUrl)) {
        var img = el('img', 'explore-avatar-img');
        img.alt = data.name || '';
        img.decoding = 'async';
        img.addEventListener('error', function () {
          this.hidden = true;
          avatar.textContent = buildInitialsMonogram(data.name);
        });
        img.src = data.thumbUrl.trim();
        avatar.appendChild(img);
      } else {
        avatar.textContent = buildInitialsMonogram(data.name);
      }
      hero.appendChild(avatar);

      var heroMeta = el('div', 'explore-hero-meta');
      heroMeta.appendChild(el('h2', 'explore-title', data.name || 'Artist', 'auto'));
      if (data.subtitle) {
        heroMeta.appendChild(el('p', 'explore-subtitle', data.subtitle, 'auto'));
      }
      if (data.role) {
        var rolesRow = el('div', 'explore-role-chips');
        var parts = String(data.role).split(/\s*\u2022\s*|\s*,\s*/).filter(Boolean);
        for (var r = 0; r < parts.length; r += 1) {
          rolesRow.appendChild(el('span', 'credit-role-chip', parts[r], 'auto'));
        }
        heroMeta.appendChild(rolesRow);
      }
      hero.appendChild(heroMeta);
      wrap.appendChild(hero);

      if (data.connectionSummary) {
        var callout = el('div', 'explore-connection-callout');
        callout.appendChild(el('span', 'explore-callout-label', 'Connection'));
        callout.appendChild(el('p', 'explore-callout-text', data.connectionSummary, 'auto'));
        wrap.appendChild(callout);
      }

      var bioParas = splitParagraphs(data.bio);
      if (bioParas.length > 0) {
        var bioBox = el('div', 'explore-prose');
        for (var b = 0; b < bioParas.length; b += 1) {
          bioBox.appendChild(el('p', 'explore-bio-para', bioParas[b], 'auto'));
        }
        wrap.appendChild(bioBox);
      } else if (!data.loadingAlbums) {
        wrap.appendChild(el('p', 'explore-empty-note', 'No biography available from Wikipedia for this person.'));
      }

      var albums = Array.isArray(data.albums) ? data.albums : [];
      if (data.loadingAlbums) {
        var albLoading = el('section', 'explore-section');
        albLoading.appendChild(el('h3', 'explore-section-title', 'Essential Albums'));
        albLoading.appendChild(el('p', 'explore-loading-note', 'Loading discography & collaborators from MusicBrainz...'));
        wrap.appendChild(albLoading);
      } else if (albums.length > 0) {
        var albSec = el('section', 'explore-section');
        albSec.appendChild(el('h3', 'explore-section-title', 'Essential Albums to Explore'));
        var albGrid = el('div', 'explore-albums-grid');
        for (var ai = 0; ai < albums.length; ai += 1) {
          (function (alb) {
            var card = el('button', 'explore-album-card is-clickable');
            card.type = 'button';
            var thumbWrap = el('div', 'explore-album-thumb-wrap');
            if (isSafeImageUrl(alb.coverUrl)) {
              var cImg = el('img', 'explore-album-thumb');
              cImg.alt = alb.title || '';
              cImg.decoding = 'async';
              cImg.addEventListener('error', function () {
                if (alb.fallbackCoverUrl && isSafeImageUrl(alb.fallbackCoverUrl) && this.src !== alb.fallbackCoverUrl.trim()) {
                  this.src = alb.fallbackCoverUrl.trim();
                  return;
                }
                this.hidden = true;
                thumbWrap.textContent = alb.year || '\u266B';
              });
              cImg.src = alb.coverUrl.trim();
              thumbWrap.appendChild(cImg);
            } else {
              thumbWrap.textContent = alb.year || '\u266B';
            }
            card.appendChild(thumbWrap);

            var info = el('div', 'explore-album-info');
            info.appendChild(el('div', 'explore-album-title', alb.title || '', 'auto'));
            var subBits = [];
            if (alb.year) subBits.push(alb.year);
            if (alb.artist && alb.artist.toLowerCase() !== String(data.name || '').toLowerCase()) {
              subBits.push(alb.artist);
            }
            if (subBits.length > 0) {
              info.appendChild(el('div', 'explore-album-sub', subBits.join(' \u2022 '), 'auto'));
            }
            card.appendChild(info);
            card.appendChild(el('span', 'explore-hop-arrow', '\u2197'));

            card.addEventListener('click', function () {
              if (typeof handlers.onExploreNode === 'function') {
                handlers.onExploreNode({
                  type: 'album',
                  album: alb.title,
                  artist: alb.artist || data.name,
                  releaseGroupId: alb.id || '',
                  label: alb.title
                });
              }
            });
            albGrid.appendChild(card);
          })(albums[ai]);
        }
        albSec.appendChild(albGrid);
        wrap.appendChild(albSec);
      }

      var connections = Array.isArray(data.connections) ? data.connections : [];
      if (!data.loadingAlbums && connections.length > 0) {
        var connSec = el('section', 'explore-section');
        connSec.appendChild(el('h3', 'explore-section-title', 'Collaborator & Band Links'));
        var connRow = el('div', 'explore-links-row');
        for (var ci = 0; ci < connections.length; ci += 1) {
          (function (conn) {
            var chip = el('button', 'explore-link-chip is-clickable');
            chip.type = 'button';
            chip.appendChild(el('span', 'explore-link-name', conn.name, 'auto'));
            if (conn.relation) {
              chip.appendChild(el('span', 'explore-link-rel', conn.relation, 'auto'));
            }
            chip.appendChild(el('span', 'explore-hop-arrow', '\u2197'));
            chip.addEventListener('click', function () {
              if (typeof handlers.onExploreNode === 'function') {
                handlers.onExploreNode({
                  type: 'person',
                  name: conn.name,
                  role: conn.relation || '',
                  label: conn.name
                });
              }
            });
            connRow.appendChild(chip);
          })(connections[ci]);
        }
        connSec.appendChild(connRow);
        wrap.appendChild(connSec);
      }

      panel.appendChild(wrap);
    }

    function renderAlbumBody(panel, data, handlers) {
      var wrap = el('div', 'explore-content');

      var hero = el('div', 'explore-hero');
      var coverBox = el('div', 'explore-album-hero-cover');
      if (isSafeImageUrl(data.coverUrl)) {
        var img = el('img', 'explore-album-hero-img');
        img.alt = data.title || '';
        img.decoding = 'async';
        img.addEventListener('error', function () {
          this.hidden = true;
          coverBox.textContent = data.year || '\u266B';
        });
        img.src = data.coverUrl.trim();
        coverBox.appendChild(img);
      } else {
        coverBox.textContent = data.year || '\u266B';
      }
      hero.appendChild(coverBox);

      var heroMeta = el('div', 'explore-hero-meta');
      heroMeta.appendChild(el('h2', 'explore-title', data.title || 'Album', 'auto'));
      if (data.artist) {
        var artistBtn = el('button', 'explore-artist-link is-clickable', data.artist, 'auto');
        artistBtn.type = 'button';
        artistBtn.addEventListener('click', function () {
          if (typeof handlers.onExploreNode === 'function') {
            handlers.onExploreNode({
              type: 'person',
              name: data.artist,
              role: 'Album Artist',
              label: data.artist
            });
          }
        });
        heroMeta.appendChild(artistBtn);
      }
      var metaBits = [data.year, data.label, data.genre].filter(Boolean);
      if (metaBits.length > 0) {
        heroMeta.appendChild(el('p', 'explore-subtitle', metaBits.join(' \u2022 '), 'auto'));
      }
      hero.appendChild(heroMeta);
      wrap.appendChild(hero);

      var synParas = splitParagraphs(data.synopsis);
      if (synParas.length > 0) {
        var synBox = el('div', 'explore-prose');
        for (var s = 0; s < synParas.length; s += 1) {
          synBox.appendChild(el('p', 'explore-bio-para', synParas[s], 'auto'));
        }
        wrap.appendChild(synBox);
      }

      var tracks = Array.isArray(data.tracks) ? data.tracks : [];
      var personnel = Array.isArray(data.personnel) ? data.personnel : [];

      if (data.loadingDetails) {
        var detLoading = el('p', 'explore-loading-note', 'Loading tracklist & credits...');
        wrap.appendChild(detLoading);
      } else if (tracks.length > 0 || personnel.length > 0) {
        var cols = el('div', 'explore-album-columns');

        if (tracks.length > 0) {
          var trSec = el('section', 'explore-album-col');
          trSec.appendChild(el('h3', 'explore-section-title', 'Tracklist'));
          var ol = el('ol', 'explore-tracklist');
          var hlNorm = String(data.highlightTrack || '').trim().toLowerCase();
          for (var ti = 0; ti < tracks.length; ti += 1) {
            var tr = tracks[ti] || {};
            var isHighlight = Boolean(hlNorm && tr.title && tr.title.toLowerCase() === hlNorm);
            var li = el('li', isHighlight ? 'explore-track-row is-highlighted' : 'explore-track-row');
            li.appendChild(el('span', 'explore-track-num', tr.number ? String(tr.number) : String(ti + 1)));
            li.appendChild(el('span', 'explore-track-title', tr.title || '', 'auto'));
            if (typeof tr.durationSecs === 'number' && tr.durationSecs > 0) {
              li.appendChild(el('span', 'explore-track-dur', formatTime(tr.durationSecs)));
            }
            ol.appendChild(li);
          }
          trSec.appendChild(ol);
          cols.appendChild(trSec);
        }

        if (personnel.length > 0) {
          var perSec = el('section', 'explore-album-col');
          perSec.appendChild(el('h3', 'explore-section-title', 'Key Personnel'));
          var perList = el('div', 'explore-personnel-list');
          for (var pi = 0; pi < personnel.length; pi += 1) {
            (function (per) {
              var btn = el('button', 'explore-person-row is-clickable');
              btn.type = 'button';
              var left = el('div', 'explore-person-row-main');
              left.appendChild(el('div', 'explore-person-row-name', per.name, 'auto'));
              if (Array.isArray(per.roles) && per.roles.length > 0) {
                left.appendChild(el('div', 'explore-person-row-roles', per.roles.slice(0, 3).join(' \u2022 '), 'auto'));
              }
              btn.appendChild(left);
              btn.appendChild(el('span', 'explore-hop-arrow', '\u2197'));
              btn.addEventListener('click', function () {
                if (typeof handlers.onExploreNode === 'function') {
                  handlers.onExploreNode({
                    type: 'person',
                    name: per.name,
                    role: Array.isArray(per.roles) ? per.roles.join(' \u2022 ') : '',
                    label: per.name
                  });
                }
              });
              perList.appendChild(btn);
            })(personnel[pi]);
          }
          perSec.appendChild(perList);
          cols.appendChild(perSec);
        }

        wrap.appendChild(cols);
      }

      panel.appendChild(wrap);
    }

    function renderTrackBody(panel, data, handlers) {
      var wrap = el('div', 'explore-content');

      // Zone 1: Track Hero & Track-Specific Details
      var hero = el('div', 'explore-hero');
      var coverBox = el('div', 'explore-album-hero-cover');
      if (isSafeImageUrl(data.coverUrl)) {
        var img = el('img', 'explore-album-hero-img');
        img.alt = data.title || '';
        img.decoding = 'async';
        img.addEventListener('error', function () {
          this.hidden = true;
          coverBox.textContent = data.year || '\u266B';
        });
        img.src = data.coverUrl.trim();
        coverBox.appendChild(img);
      } else {
        coverBox.textContent = data.year || '\u266B';
      }
      hero.appendChild(coverBox);

      var heroMeta = el('div', 'explore-hero-meta');
      var eyebrow = el('div', 'explore-eyebrow-row');
      eyebrow.appendChild(el('span', 'explore-kind-badge is-track', 'Recommended Track'));
      var eyebrowBits = [];
      if (typeof data.durationSecs === 'number' && data.durationSecs > 0) {
        eyebrowBits.push(formatTime(data.durationSecs));
      }
      if (data.year) {
        eyebrowBits.push(data.year);
      }
      if (eyebrowBits.length > 0) {
        eyebrow.appendChild(el('span', 'explore-eyebrow-meta', eyebrowBits.join(' \u2022 ')));
      }
      heroMeta.appendChild(eyebrow);

      heroMeta.appendChild(el('h2', 'explore-title', data.title || 'Track', 'auto'));
      if (data.artist) {
        var artistBtn = el('button', 'explore-artist-link is-clickable', data.artist, 'auto');
        artistBtn.type = 'button';
        artistBtn.addEventListener('click', function () {
          if (typeof handlers.onExploreNode === 'function') {
            handlers.onExploreNode({
              type: 'person',
              name: data.artist,
              role: 'Track Artist',
              label: data.artist
            });
          }
        });
        heroMeta.appendChild(artistBtn);
      }
      hero.appendChild(heroMeta);
      wrap.appendChild(hero);

      if (data.connectionSummary) {
        var callout = el('div', 'explore-connection-callout');
        callout.appendChild(el('span', 'explore-callout-label', 'Why It\u2019s Connected'));
        callout.appendChild(el('p', 'explore-callout-text', data.connectionSummary, 'auto'));
        wrap.appendChild(callout);
      }

      var aboutParas = splitParagraphs(data.trackAbout);
      var songwriters = Array.isArray(data.songwriters) ? data.songwriters.filter(Boolean) : [];
      if (aboutParas.length > 0 || songwriters.length > 0) {
        var aboutSec = el('section', 'explore-section');
        aboutSec.appendChild(el('h3', 'explore-section-title', 'About This Track'));
        if (aboutParas.length > 0) {
          var aboutProse = el('div', 'explore-prose');
          for (var ai = 0; ai < aboutParas.length; ai += 1) {
            aboutProse.appendChild(el('p', 'explore-bio-para', aboutParas[ai], 'auto'));
          }
          aboutSec.appendChild(aboutProse);
        }
        if (songwriters.length > 0) {
          aboutSec.appendChild(el('p', 'explore-track-meta-note', 'Written by ' + songwriters.join(', '), 'auto'));
        }
        wrap.appendChild(aboutSec);
      }

      var credits = Array.isArray(data.credits) ? data.credits : [];
      if (data.loadingDetails) {
        wrap.appendChild(el('p', 'explore-loading-note', 'Loading track credits & parent album...'));
      } else if (credits.length > 0) {
        var credSec = el('section', 'explore-section');
        credSec.appendChild(el(
          'h3',
          'explore-section-title',
          data.creditsScope === 'album' ? 'Album & Session Credits' : 'Track Credits'
        ));
        var credRow = el('div', 'explore-links-row');
        for (var ci = 0; ci < credits.length; ci += 1) {
          (function (per) {
            if (!per || !per.name) return;
            var chip = el('button', 'explore-link-chip is-clickable');
            chip.type = 'button';
            chip.appendChild(el('span', 'explore-link-name', per.name, 'auto'));
            var roleList = Array.isArray(per.roles) ? per.roles.filter(Boolean) : [];
            if (roleList.length > 0) {
              chip.appendChild(el('span', 'explore-link-rel', roleList[0], 'auto'));
            }
            chip.appendChild(el('span', 'explore-hop-arrow', '\u2197'));
            chip.addEventListener('click', function () {
              if (typeof handlers.onExploreNode === 'function') {
                handlers.onExploreNode({
                  type: 'person',
                  name: per.name,
                  role: roleList.join(' \u2022 '),
                  label: per.name
                });
              }
            });
            credRow.appendChild(chip);
          })(credits[ci]);
        }
        credSec.appendChild(credRow);
        wrap.appendChild(credSec);
      }

      // Zone 2: Clearly Labeled Parent Album Container
      var parentAlbum = data.parentAlbum && typeof data.parentAlbum === 'object' ? data.parentAlbum : null;
      if (parentAlbum && parentAlbum.title) {
        var albumCard = el('section', 'explore-parent-album-card');
        var albumHeader = el('div', 'explore-parent-album-header');
        var albumHeadMain = el('div', 'explore-parent-album-head-main');

        var albumEyebrow = el('div', 'explore-eyebrow-row');
        albumEyebrow.appendChild(el('span', 'explore-kind-badge is-album', 'Appears On Album'));
        var albumMetaBits = [parentAlbum.year, parentAlbum.label, parentAlbum.genre].filter(Boolean);
        if (albumMetaBits.length > 0) {
          albumEyebrow.appendChild(el('span', 'explore-eyebrow-meta', albumMetaBits.join(' \u2022 ')));
        }
        albumHeadMain.appendChild(albumEyebrow);
        albumHeadMain.appendChild(el('h3', 'explore-parent-album-title', parentAlbum.title, 'auto'));
        albumHeader.appendChild(albumHeadMain);

        var fullAlbumBtn = el('button', 'explore-parent-album-hop is-clickable', 'Full Album \u2197');
        fullAlbumBtn.type = 'button';
        fullAlbumBtn.addEventListener('click', function () {
          if (typeof handlers.onExploreNode === 'function') {
            handlers.onExploreNode({
              type: 'album',
              album: parentAlbum.title,
              artist: parentAlbum.artist || data.artist || '',
              releaseGroupId: parentAlbum.releaseGroupId || '',
              trackTitle: data.title || '',
              label: parentAlbum.title
            });
          }
        });
        albumHeader.appendChild(fullAlbumBtn);
        albumCard.appendChild(albumHeader);

        var synParas = splitParagraphs(parentAlbum.synopsis);
        if (synParas.length > 0) {
          var synWrap = el('div', 'explore-parent-album-synopsis');
          for (var si = 0; si < synParas.length; si += 1) {
            synWrap.appendChild(el('p', 'explore-bio-para', synParas[si], 'auto'));
          }
          albumCard.appendChild(synWrap);
        }

        var albTracks = Array.isArray(parentAlbum.tracks) ? parentAlbum.tracks : [];
        if (albTracks.length > 0) {
          albumCard.appendChild(el('h4', 'explore-section-title', 'Track in Album Context'));
          var ol = el('ol', 'explore-tracklist');
          var hlNorm = String(data.title || '').trim().toLowerCase();
          for (var ti = 0; ti < albTracks.length; ti += 1) {
            var tr = albTracks[ti] || {};
            var isHighlight = Boolean(hlNorm && tr.title && tr.title.trim().toLowerCase() === hlNorm);
            var li = el('li', isHighlight ? 'explore-track-row is-highlighted' : 'explore-track-row');
            li.appendChild(el('span', 'explore-track-num', tr.number ? String(tr.number) : String(ti + 1)));
            li.appendChild(el('span', 'explore-track-title', tr.title || '', 'auto'));
            if (isHighlight) {
              li.appendChild(el('span', 'explore-track-selected-pill', 'Selected'));
            }
            if (typeof tr.durationSecs === 'number' && tr.durationSecs > 0) {
              li.appendChild(el('span', 'explore-track-dur', formatTime(tr.durationSecs)));
            }
            ol.appendChild(li);
          }
          albumCard.appendChild(ol);
        }

        wrap.appendChild(albumCard);
      }

      panel.appendChild(wrap);
    }

    UIManager.prototype.renderExploreState = function (exploreState) {
      var st = exploreState || {};
      var trail = Array.isArray(st.trail) ? st.trail : [];
      var active = trail.length > 0;
      var handlers = this._handlers || {};

      renderBreadcrumbs(st, handlers);

      if (!active) {
        toggleExplorePanels(false);
        if (this._activeViewId && typeof this.switchStageView === 'function') {
          this.switchStageView(this._activeViewId, { immediate: true, focusView: false });
        } else {
          this._updateStageFooterSource('');
        }
        return;
      }

      toggleExplorePanels(true);

      var panel = byId('view-explore');
      if (!panel) {
        return;
      }
      clearElement(panel);
      panel.scrollTop = 0;

      var nodeData = st.nodeData || null;
      if (st.loading && !nodeData) {
        var cur = trail[trail.length - 1] || {};
        var skel = el('div', 'explore-loading-wrap');
        skel.appendChild(el('h2', 'explore-title', cur.label || 'Exploring...', 'auto'));
        skel.appendChild(el('p', 'explore-loading-note', 'Fetching liner notes & discography...'));
        panel.appendChild(skel);
      } else if (nodeData && nodeData.kind === 'track') {
        renderTrackBody(panel, nodeData, handlers);
      } else if (nodeData && nodeData.kind === 'album') {
        renderAlbumBody(panel, nodeData, handlers);
      } else if (nodeData && nodeData.kind === 'person') {
        renderPersonBody(panel, nodeData, handlers);
      } else {
        var emptyWrap = el('div', 'explore-empty-wrap');
        emptyWrap.appendChild(el('p', 'empty-state', st.errorMessage || 'No additional liner notes found for this entry.'));
        var retBtn = el('button', 'explore-exit-btn', '\u2190 Return to Live Track');
        retBtn.type = 'button';
        retBtn.addEventListener('click', function () {
          if (typeof handlers.onExitExploreToLive === 'function') {
            handlers.onExitExploreToLive();
          }
        });
        emptyWrap.appendChild(retBtn);
        panel.appendChild(emptyWrap);
      }

      var footerContainer = byId('stage-footer-source');
      if (footerContainer) {
        clearElement(footerContainer);
        var srcLabel = nodeData && nodeData.sourceLabel ? stripSourcePrefix(nodeData.sourceLabel) : '';
        if (srcLabel) {
          footerContainer.appendChild(createSourceBadge(srcLabel, false));
          footerContainer.hidden = false;
        } else {
          footerContainer.hidden = true;
        }
      }
    };
  }

  var UIExplore = {
    attach: attach
  };

  root.BluOSTV.UIExplore = UIExplore;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = UIExplore;
  }
})(typeof window !== 'undefined' ? window : globalThis);
