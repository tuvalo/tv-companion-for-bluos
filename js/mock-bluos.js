/**
 * @fileoverview In-memory BluOS HTTP simulator and curated demo track dataset.
 *
 * Responsibilities:
 * - Intercepts `fetch()` calls targeting `mock-bluos:11000` when Demo Mode is
 *   enabled (or when injected into `BluOSController` in tests).
 * - Implements `/SyncStatus`, ETag-blocking `/Status` long-polls, `/Pause`,
 *   `/Play`, `/Skip`, `/Back`, `/Volume`, and `/Artwork` SVG generation.
 * - Supplies curated `getMockMetadata()` fixtures covering synced lyrics,
 *   unsynced lyrics, short-prose consolidation, and Pure Showcase fallback.
 *
 * Dependencies: None.
 * Exports: `window.BluOSTV.MockBluOS` / `module.exports`
 */
(function (root) {
  'use strict';

  // ============================================================================
  // 1. Procedural SVG Artwork & Demo Track Dataset
  // ============================================================================

  function createArtworkSvg(track) {
    var palette = track.palette || ['#1a2332', '#3d5a80', '#e0fbfc'];
    var bg1 = palette[0];
    var bg2 = palette[1];
    var accent = palette[2];
    var title = String(track.title || '').replace(/[<>&"]/g, '');
    var artist = String(track.artist || '').replace(/[<>&"]/g, '');
    var album = String(track.album || '').replace(/[<>&"]/g, '');

    return [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600">',
      '<defs>',
      '<linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%">',
      '<stop offset="0%" stop-color="' + bg1 + '"/>',
      '<stop offset="100%" stop-color="' + bg2 + '"/>',
      '</linearGradient>',
      '</defs>',
      '<rect width="600" height="600" fill="url(#g)"/>',
      '<circle cx="300" cy="255" r="145" fill="none" stroke="' + accent + '" stroke-opacity="0.35" stroke-width="2"/>',
      '<circle cx="300" cy="255" r="95" fill="' + accent + '" fill-opacity="0.14"/>',
      '<circle cx="300" cy="255" r="24" fill="' + accent + '" fill-opacity="0.85"/>',
      '<text x="300" y="470" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="26" font-weight="700">' + album + '</text>',
      '<text x="300" y="510" text-anchor="middle" fill="' + accent + '" font-family="sans-serif" font-size="20">' + artist + '</text>',
      '<text x="300" y="545" text-anchor="middle" fill="#ffffff" fill-opacity="0.65" font-family="sans-serif" font-size="16">' + title + '</text>',
      '</svg>'
    ].join('');
  }

  function createArtworkDataUrl(track) {
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(createArtworkSvg(track));
  }

  function resolveDemoArtworkUrl(track) {
    if (track && track.coverAsset &&
        typeof window !== 'undefined' &&
        window.location &&
        /^https?:$/i.test(window.location.protocol)) {
      if (typeof URL === 'function' && window.location.href) {
        try {
          return new URL(track.coverAsset, window.location.href).href;
        } catch (_err) {
          // Fall back to relative path
        }
      }
      return track.coverAsset;
    }
    return createArtworkDataUrl(track || {});
  }

  var MOCK_TRACKS = [
    {
      id: 'mock-0',
      title: 'Glass Harbor',
      artist: 'Kestrel & Loom',
      album: 'Northern Telemetry',
      year: '2021',
      quality: 'FLAC 24-bit/96kHz',
      streamFormat: 'FLAC 96000/24/2',
      service: 'Tidal',
      totlen: 251,
      palette: ['#0f172a', '#1e293b', '#f43f5e'],
      coverAsset: './demo-assets/cover-northern-telemetry.jpg',
      metadata: {
        lyricsType: 'synced',
        syncedLyrics: [
          '[00:08.00] (Warm analog poly-synth chords fade in)',
          '[00:18.20] Northern Telemetry — Opening harbor pulse',
          '[00:29.50] Rain along the breakwater stone',
          '[00:35.80] Lanterns drifting through the harbor glass',
          '[00:46.20] Every signal finds its quiet lane',
          '[00:56.50] Every echo settles into place',
          '[01:08.00] Counting buoys by the midnight tide',
          '[01:18.40] Silver static on the copper wire',
          '[01:29.10] Paper charts upon the studio floor',
          '[01:41.00] Waiting for the northern lights to clear',
          '[01:54.00] Two horizons meeting in the mist',
          '[02:05.50] Two horizons breathing out of time',
          '[02:16.20] What was written in the logbook margin?',
          '[02:27.40] What was carried past the outer bell?',
          '[02:40.00] Carried past, carried past the bell...',
          '[03:05.00] Every echo settles into place',
          '[03:32.00] (Tape-delay vocal loops pan across stereo field)'
        ].join('\n'),
        unsyncedLyrics: [
          'Rain along the breakwater stone',
          'Lanterns drifting through the harbor glass',
          'Counting buoys by the midnight tide',
          'Two horizons meeting in the mist',
          'Every echo settles into place'
        ].join('\n'),
        anecdoteItems: [
          {
            title: 'Harbor Poly-Synth Patch',
            category: 'Composition',
            body: 'Nadia Solberg sketched the opening four-chord motif on a vintage 1978 polyphonic synthesizer during a winter residency in Bergen after stepping away from guitar arrangements.'
          },
          {
            title: 'Asymmetrical 10/4 Meter',
            category: 'Production',
            body: 'The interlocking electric piano pulse runs in an asymmetrical 10/4 pattern grouped as 3+3+2+2, giving each bar a suspended, drifting sense of gravity.'
          },
          {
            title: 'Quarter-Inch Tape Splicing',
            category: 'Recording',
            body: 'Producer Maren Lind bounced Solberg\'s vocal phrases onto quarter-inch tape, slicing short syllable tails and reversing them beneath the final chorus.'
          }
        ],
        artistProfile: {
          name: 'Kestrel & Loom',
          bio: 'Kestrel & Loom are an experimental art-rock and electronic duo formed in Bergen in 2012 by multi-instrumentalists Nadia Solberg and Henrik Vale, later joined in the studio by drummer Toby Ashworth. After building an underground following with crystalline acoustic records, the duo transformed their sonic palette at the end of the decade, weaving modular synthesis, brass ensembles, tape manipulation, and polyrhythmic percussion into atmospheric songwriting tailored for late-night headphone listening.',
          country: 'Norway',
          formedYear: '2012',
          genre: 'Art Rock / Electronic',
          style: 'Chamber Electronic',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        albumDive: {
          title: 'Northern Telemetry',
          artist: 'Kestrel & Loom',
          year: '2021',
          label: 'Fjordline Records',
          genre: 'Electronic / Art Rock',
          style: 'Experimental',
          review: 'Released in October 2021, Northern Telemetry marked a decisive artistic pivot for Kestrel & Loom. Setting aside traditional verse-chorus guitar structures, the duo embraced motorik percussion, warm analog keyboards, and understated chamber arrangements. Opener "Glass Harbor" sets the tone within seconds: gently detuned electric piano chords bloom out of silence before layered vocal loops take over. Widely praised for its dynamic headroom and tactile production, the record remains a benchmark for modern studio craft.',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        relatedArtists: [
          { name: 'Nadia Solberg', reason: 'Co-founder solo electronics and vocal layering' },
          { name: 'Static Meridian', reason: 'Syncopated analog synth grooves' },
          { name: 'Velvet Pier', reason: 'Atmospheric harbor-side studio production' },
          { name: 'Sora Kanno', reason: 'Avant-garde electronic vocal experimentation' },
          { name: 'Fjord Archive', reason: 'Expansive Nordic electro-acoustic textures' }
        ],
        relatedTracks: [
          { name: 'Sodium Rain', title: 'Sodium Rain', artist: 'Kestrel & Loom', reason: 'Modular synth percussion companion on Northern Telemetry' },
          { name: 'Beacon Nine', title: 'Beacon Nine', artist: 'Kestrel & Loom', reason: 'Asymmetrical rhythmic phrasing' },
          { name: 'Harbor Fog', title: 'Harbor Fog', artist: 'Velvet Pier', reason: 'Widescreen melancholy and electric piano warmth' },
          { name: 'Cold Lattice', title: 'Cold Lattice', artist: 'Nadia Solberg', reason: 'Polyphonic analog synth pulse' }
        ],
        tags: ['Electronic', 'Art Rock', 'Experimental', '2020s'],
        credits: {
          songwriting: [
            { name: 'Nadia Solberg', roles: ['Writer', 'Composer', 'Lyricist'] },
            { name: 'Henrik Vale', roles: ['Writer'] },
            { name: 'Toby Ashworth', roles: ['Writer'] }
          ],
          performers: [
            { name: 'Nadia Solberg', roles: ['Lead Vocals', 'Analog Poly-Synth', 'Electric Piano'] },
            { name: 'Henrik Vale', roles: ['Modular Synthesizer'] },
            { name: 'Toby Ashworth', roles: ['Percussion', 'Bass'] }
          ],
          production: [
            { name: 'Maren Lind', roles: ['Producer', 'Recording', 'Mix'] },
            { name: 'Kestrel & Loom', roles: ['Producer'] },
            { name: 'Owen Takahashi', roles: ['Mastering'] }
          ],
          other: [],
          scope: 'album',
          releaseTitle: 'Northern Telemetry',
          releaseDate: '2021-10-08',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      }
    },
    {
      id: 'mock-1',
      title: 'Cinder Waltz',
      artist: 'Velvet Pier',
      album: 'Low Tide Architecture',
      year: '2019',
      quality: 'FLAC 16-bit/44.1kHz',
      streamFormat: 'FLAC 44100/16/2',
      service: 'Tidal',
      totlen: 330,
      palette: ['#0b090a', '#2b192e', '#c77dff'],
      coverAsset: './demo-assets/cover-low-tide-architecture.jpg',
      metadata: {
        lyricsType: 'unsynced',
        syncedLyrics: null,
        unsyncedLyrics: [
          'Embers on the timber stair',
          'Smoke rises thin through salty air',
          'Steady as a clockwork tide',
          'Shadows along the seawall side',
          'Keep the lantern burning low',
          'Steady as the currents go',
          '',
          'Cinder waltz across the quay',
          'Steady as the winter sea',
          '',
          'Footsteps on the iron grate',
          'Night ferries idle by the gate',
          'Keep the lantern burning low',
          'Quiet where the deep ships go',
          'Most patient mirror',
          'Steady as the currents go'
        ].join('\n'),
        anecdoteItems: [
          {
            title: 'Harpsichord & Sub-Bass Loop',
            category: 'Production',
            body: 'The signature baroque harpsichord figure was sampled from a dusty 1971 chamber-jazz pressing and anchored to a muted 77 BPM heartbeat kick drum.'
          },
          {
            title: 'Late-Night Vocal One-Take',
            category: 'Recording',
            body: 'Guest vocalist Clara Okafor wrote the vocal counter-melody in a single midnight session, tracking three stacked harmonies with ribbon microphones.'
          },
          {
            title: 'Recorded in a Converted Boathouse',
            category: 'History',
            body: 'Devon Marlowe rigged custom bass traps inside a cedar boathouse on the Severn estuary, capturing natural wood resonance across the drum room.'
          }
        ],
        artistProfile: {
          name: 'Velvet Pier',
          bio: 'Velvet Pier are a Bristol-based downtempo and trip-hop collective founded in 2009 by producers Devon Marlowe and Theo Vance. Drawing from dub bass culture, dusty jazz breakbeats, upright strings, and noir cinema scores, the collective built a reputation for slow-burning, widescreen arrangements. Their collaborations with guest vocalists including Clara Okafor and Tomas Lindqvist became staples of late-night audiophile listening rooms.',
          country: 'United Kingdom',
          formedYear: '2009',
          genre: 'Trip Hop / Electronic',
          style: 'Downtempo',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        albumDive: {
          title: 'Low Tide Architecture',
          artist: 'Velvet Pier',
          year: '2019',
          label: 'Estuary Sound',
          genre: 'Trip Hop / Electronic',
          style: 'Downtempo',
          review: 'Low Tide Architecture (2019) steered Velvet Pier away from their sunnier debut grooves into darker, tactile territory defined by tape saturation, sub-bass weight, and architectural space. Positioned at the emotional center of the album, "Cinder Waltz" balances cavernous low end with fragile illumination: a measured 77 BPM pulse supports Clara Okafor\'s crystalline phrasing and sparse harpsichord arpeggios.',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        relatedArtists: [
          { name: 'Kestrel & Loom', reason: 'Shared atmospheric European studio sensibility' },
          { name: 'Clara Okafor', reason: 'Featured vocalist and lyricist' },
          { name: 'Static Meridian', reason: 'Analog dub and downtempo architecture' },
          { name: 'Lantern Quartet', reason: 'Cinematic string and breakbeat crossovers' },
          { name: 'Harbor Choir', reason: 'Layered nocturnal vocal arrangements' }
        ],
        relatedTracks: [
          { name: 'Iron Quay', title: 'Iron Quay', artist: 'Velvet Pier', reason: 'Opening bass-driven tension on Low Tide Architecture' },
          { name: 'Glass Harbor', title: 'Glass Harbor', artist: 'Kestrel & Loom', reason: 'Late-night electric piano warmth' },
          { name: 'Rain on Slate', title: 'Rain on Slate', artist: 'Clara Okafor', reason: 'Intimate vocal showcase with sparse percussion' },
          { name: 'Saltwater Clock', title: 'Saltwater Clock', artist: 'Static Meridian', reason: 'Slow-motion dub pulse' }
        ],
        tags: ['Trip Hop', 'Downtempo', 'Bristol Sound', '2010s'],
        credits: {
          songwriting: [
            { name: 'Clara Okafor', roles: ['Lyricist', 'Writer'] },
            { name: 'Devon Marlowe', roles: ['Composer', 'Writer'] },
            { name: 'Theo Vance', roles: ['Composer', 'Writer'] }
          ],
          performers: [
            { name: 'Clara Okafor', roles: ['Lead Vocals'] },
            { name: 'Theo Vance', roles: ['Drums', 'Sub-Bass'] },
            { name: 'Amina Patel', roles: ['Harpsichord', 'Keyboards'] }
          ],
          production: [
            { name: 'Velvet Pier', roles: ['Producer'] },
            { name: 'Devon Marlowe', roles: ['Producer', 'Programming', 'Mix'] }
          ],
          other: [],
          scope: 'album',
          releaseTitle: 'Low Tide Architecture',
          releaseDate: '2019-04-18',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      }
    },
    {
      id: 'mock-2',
      title: 'Prelude in Pale Amber',
      artist: 'Soren Halvorsen',
      album: 'Felt & Brass',
      year: '2022',
      quality: 'FLAC 24-bit/48kHz',
      streamFormat: 'FLAC 48000/24/2',
      service: 'Library',
      totlen: 125,
      palette: ['#1b1b1e', '#373f51', '#d8a47f'],
      coverAsset: './demo-assets/cover-felt-and-brass.jpg',
      metadata: {
        lyricsType: 'none',
        syncedLyrics: null,
        unsyncedLyrics: null,
        anecdoteItems: [
          {
            title: 'Close-Mic Felt Piano',
            category: 'Recording',
            body: 'Soren Halvorsen placed a strip of wool felt between the hammers and strings of an upright grand, capturing the subtle mechanical key clicks alongside warm overtones.'
          },
          {
            title: 'Two-Minute Study in Simplicity',
            category: 'Composition',
            body: 'Written in a single morning rainstorm, the sparse left-hand arpeggios leave generous room for natural room decay on high-resolution playback systems.'
          }
        ],
        // Intentionally < 400 characters each to verify Smart Card Consolidation
        artistProfile: {
          name: 'Soren Halvorsen',
          bio: 'Soren Halvorsen is a Danish pianist and composer known for intimate felt-piano miniatures, chamber electronics, and quiet acoustic studies recorded in Copenhagen.',
          country: 'Denmark',
          formedYear: '2015',
          genre: 'Modern Classical / Ambient',
          style: 'Felt Piano',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        albumDive: {
          title: 'Felt & Brass',
          artist: 'Soren Halvorsen',
          year: '2022',
          label: 'Nordic Quiet',
          genre: 'Modern Classical / Ambient',
          style: 'Solo Piano',
          review: 'Felt & Brass (2022) pairs close-mic upright piano sketches with muted flugelhorn phrasing. "Prelude in Pale Amber" stands out as a two-minute study in understated acoustic warmth.',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        },
        relatedArtists: [
          { name: 'Fjord Archive', reason: 'Minimalist acoustic warmth and tape hush' },
          { name: 'Kestrel & Loom', reason: 'Scandinavian studio precision' },
          { name: 'Amina Patel', reason: 'Intimate keyboard miniatures' }
        ],
        relatedTracks: [
          { name: 'Morning Wool', title: 'Morning Wool', artist: 'Soren Halvorsen', reason: 'Companion solo piano miniature from Felt & Brass' },
          { name: 'Driftwood Study', title: 'Driftwood Study', artist: 'Fjord Archive', reason: 'Warm ambient stillness' }
        ],
        tags: ['Instrumental', 'Modern Classical', 'Ambient', 'Solo Piano'],
        credits: {
          songwriting: [
            { name: 'Soren Halvorsen', roles: ['Composer'] }
          ],
          performers: [
            { name: 'Soren Halvorsen', roles: ['Felt Upright Piano'] }
          ],
          production: [
            { name: 'Soren Halvorsen', roles: ['Producer', 'Recording'] }
          ],
          other: [],
          scope: 'album',
          releaseTitle: 'Felt & Brass',
          releaseDate: '2022-11-04',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      }
    },
    {
      id: 'mock-3',
      title: 'Studio Test Tape #04',
      artist: 'Unknown Session Ensemble',
      album: 'Private Pressing',
      year: '2024',
      quality: 'WAV 24-bit/192kHz',
      streamFormat: 'WAV 192000/24/2',
      service: 'Local USB',
      totlen: 198,
      palette: ['#111111', '#262626', '#94a3b8'],
      metadata: {
        lyricsType: 'none',
        syncedLyrics: null,
        unsyncedLyrics: null,
        anecdoteItems: [],
        artistProfile: null,
        albumDive: null,
        relatedArtists: [],
        relatedTracks: [],
        tags: [],
        isEmpty: true
      }
    }
  ];

  function escapeXml(val) {
    return String(val === undefined || val === null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function cloneValue(val) {
    return JSON.parse(JSON.stringify(val));
  }

  function getMockMetadata(track) {
    var matched = null;
    if (typeof track === 'number' && MOCK_TRACKS[track]) {
      matched = MOCK_TRACKS[track];
    } else if (track && typeof track === 'object') {
      var targetId = track.id ? String(track.id) : '';
      var targetTitle = String(track.title || track.name || track.title1 || '').trim().toLowerCase();
      var targetArtist = String(track.artist || track.title2 || '').trim().toLowerCase();
      for (var i = 0; i < MOCK_TRACKS.length; i += 1) {
        var candidate = MOCK_TRACKS[i];
        if (targetId && candidate.id === targetId) {
          matched = candidate;
          break;
        }
        if (targetTitle &&
            candidate.title.toLowerCase() === targetTitle &&
            (!targetArtist || candidate.artist.toLowerCase() === targetArtist)) {
          matched = candidate;
          break;
        }
      }
    }

    if (!matched || matched.metadata.isEmpty) {
      var emptyTrack = matched || track || {};
      return {
        title: emptyTrack.title || '',
        year: emptyTrack.year || '',
        coverArt: matched
          ? { url: createArtworkDataUrl(matched), source: 'bluos', sourceLabel: 'Source: BluOS' }
          : null,
        lyrics: null,
        artist: null,
        album: null,
        anecdotes: null,
        credits: null,
        related: null,
        syncedLyrics: null,
        unsyncedLyrics: null,
        lyricsType: 'none',
        artistBio: '',
        albumReview: '',
        relatedArtists: [],
        relatedTracks: [],
        tags: [],
        isEmpty: true
      };
    }

    var m = matched.metadata;
    var hasSynced = Boolean(m.syncedLyrics);
    var hasUnsynced = Boolean(m.unsyncedLyrics);

    var lyricsSection = (hasSynced || hasUnsynced)
      ? {
          syncedLyrics: m.syncedLyrics || '',
          plainLyrics: m.unsyncedLyrics || '',
          instrumental: false,
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      : null;

    var anecdotesSection = m.anecdoteItems && m.anecdoteItems.length > 0
      ? {
          items: cloneValue(m.anecdoteItems),
          isAiGenerated: false,
          badgeText: '',
          modelLabel: '',
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      : null;

    var relatedSection = (m.relatedArtists.length > 0 || m.relatedTracks.length > 0)
      ? {
          artists: cloneValue(m.relatedArtists),
          tracks: cloneValue(m.relatedTracks),
          source: 'demo',
          sourceLabel: 'Demo Mode'
        }
      : null;

    var artistSection = m.artistProfile ? cloneValue(m.artistProfile) : null;
    var albumSection = m.albumDive ? cloneValue(m.albumDive) : null;
    var creditsSection = m.credits ? cloneValue(m.credits) : null;

    return {
      title: matched.title,
      year: matched.year,
      coverArt: {
        url: resolveDemoArtworkUrl(matched),
        source: 'bluos',
        sourceLabel: 'Source: BluOS'
      },
      lyrics: lyricsSection,
      artist: artistSection,
      album: albumSection,
      anecdotes: anecdotesSection,
      credits: creditsSection,
      related: relatedSection,
      lyricsType: m.lyricsType,
      syncedLyrics: m.syncedLyrics,
      unsyncedLyrics: m.unsyncedLyrics,
      artistBio: artistSection ? artistSection.bio : '',
      albumReview: albumSection ? albumSection.review : '',
      relatedArtists: relatedSection ? cloneValue(relatedSection.artists) : [],
      relatedTracks: relatedSection ? cloneValue(relatedSection.tracks) : [],
      tags: cloneValue(m.tags || []),
      isEmpty: false
    };
  }

  function createResponse(status, contentType, bodyText) {
    var textStr = String(bodyText === undefined || bodyText === null ? '' : bodyText);
    var headersMap = {
      'content-type': contentType || 'text/plain; charset=utf-8'
    };
    return {
      ok: status >= 200 && status < 300,
      status: status,
      statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
      headers: {
        get: function (name) {
          return headersMap[String(name || '').toLowerCase()] || null;
        }
      },
      text: function () {
        return Promise.resolve(textStr);
      },
      json: function () {
        return Promise.resolve(JSON.parse(textStr));
      }
    };
  }

  function makeAbortError() {
    var err = new Error('The operation was aborted.');
    err.name = 'AbortError';
    return err;
  }

  var MOCK_PLAYERS = [
    {
      host: 'mock-bluos',
      hosts: ['mock-bluos', 'mock-bluos.local', 'demo-bluos', 'demo.bluos.local'],
      mac: '00:11:22:33:44:55',
      name: 'Living Room Streamer',
      model: 'Demo Streamer M1',
      brand: 'BluOS',
      initialTrackIndex: 0,
      initialState: 'play',
      initialSecs: 12,
      initialVolume: 38
    },
    {
      host: 'mock-bluos-studio',
      hosts: ['mock-bluos-studio'],
      mac: '00:11:22:33:44:66',
      name: 'Studio Monitor',
      model: 'Demo Node N2',
      brand: 'BluOS',
      initialTrackIndex: 1,
      initialState: 'play',
      initialSecs: 44,
      initialVolume: 46
    },
    {
      host: 'mock-bluos-study',
      hosts: ['mock-bluos-study'],
      mac: '00:11:22:33:44:77',
      name: 'Study Desk',
      model: 'Demo Pulse P1',
      brand: 'BluOS',
      initialTrackIndex: 2,
      initialState: 'pause',
      initialSecs: 31,
      initialVolume: 28
    }
  ];

  function MockBluOSServer(options) {
    var opts = options || {};
    this.tracks = Array.isArray(opts.tracks) && opts.tracks.length > 0
      ? opts.tracks
      : MOCK_TRACKS;
    this.trackIndex = typeof opts.initialTrackIndex === 'number'
      ? ((opts.initialTrackIndex % this.tracks.length) + this.tracks.length) % this.tracks.length
      : 0;
    this.state = opts.initialState || 'play';
    this.secs = typeof opts.initialSecs === 'number' ? opts.initialSecs : 12;
    this.volume = typeof opts.initialVolume === 'number' ? opts.initialVolume : 38;
    this.mute = Boolean(opts.initialMute);
    this.mac = opts.mac || '00:11:22:33:44:55';
    this.name = opts.name || 'Living Room Streamer';
    this.model = opts.model || 'Demo Streamer M1';
    this.brand = opts.brand || 'BluOS';
    this.etag = 1;
    this.longPollHoldMs = typeof opts.longPollHoldMs === 'number' && opts.longPollHoldMs >= 0
      ? opts.longPollHoldMs
      : 15000;
    this.hosts = Array.isArray(opts.hosts) && opts.hosts.length > 0
      ? opts.hosts.map(function (h) { return String(h).toLowerCase(); })
      : ['mock-bluos', 'mock-bluos.local', 'demo-bluos', 'demo.bluos.local'];
    this._waiters = [];

    this._extraServers = [];
    var hasCustomHosts = Array.isArray(opts.hosts) && opts.hosts.length > 0;
    if (!opts._isChild && !opts.singlePlayer && !hasCustomHosts) {
      for (var i = 1; i < MOCK_PLAYERS.length; i += 1) {
        var room = MOCK_PLAYERS[i];
        this._extraServers.push(new MockBluOSServer({
          _isChild: true,
          tracks: this.tracks,
          longPollHoldMs: this.longPollHoldMs,
          hosts: room.hosts,
          mac: room.mac,
          name: room.name,
          model: room.model,
          brand: room.brand,
          initialTrackIndex: room.initialTrackIndex,
          initialState: room.initialState,
          initialSecs: room.initialSecs,
          initialVolume: room.initialVolume
        }));
      }
    }
  }

  MockBluOSServer.MOCK_HOST = 'mock-bluos';

  MockBluOSServer.prototype.getDemoPlayers = function () {
    var all = [this].concat(this._extraServers || []);
    var out = [];
    for (var i = 0; i < all.length; i += 1) {
      var srv = all[i];
      var host = srv.hosts && srv.hosts.length > 0 ? srv.hosts[0] : 'mock-bluos';
      out.push({
        ip: host,
        host: host,
        port: 11000,
        mac: srv.mac,
        name: srv.name,
        model: srv.model,
        brand: srv.brand
      });
    }
    return out;
  };

  MockBluOSServer.prototype.getCurrentTrack = function () {
    return this.tracks[this.trackIndex] || this.tracks[0];
  };

  MockBluOSServer.prototype.notifyChange = function () {
    this.etag += 1;
    var waiters = this._waiters.splice(0, this._waiters.length);
    for (var i = 0; i < waiters.length; i += 1) {
      waiters[i].resolveNow();
    }
  };

  MockBluOSServer.prototype.advanceSeconds = function (delta) {
    var amount = Number(delta);
    if (!Number.isFinite(amount) || amount === 0) {
      return;
    }
    var track = this.getCurrentTrack();
    var totlen = track && typeof track.totlen === 'number' ? track.totlen : 200;
    var nextSecs = this.secs + amount;
    var trackChanged = false;
    while (totlen > 0 && nextSecs >= totlen) {
      nextSecs -= totlen;
      this.trackIndex = (this.trackIndex + 1) % this.tracks.length;
      track = this.getCurrentTrack();
      totlen = track && typeof track.totlen === 'number' ? track.totlen : 200;
      trackChanged = true;
    }
    if (nextSecs < 0) {
      nextSecs = 0;
    }
    this.secs = Math.floor(nextSecs);
    if (trackChanged) {
      this.notifyChange();
    }
  };

  MockBluOSServer.prototype.setState = function (nextState) {
    this.state = String(nextState || 'play');
    this.notifyChange();
  };

  MockBluOSServer.prototype.getSyncStatusXml = function () {
    return [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<SyncStatus etag="' + escapeXml(this.etag) + '"' +
        ' id="' + escapeXml(this.mac) + '"' +
        ' mac="' + escapeXml(this.mac) + '"' +
        ' name="' + escapeXml(this.name) + '"' +
        ' model="' + escapeXml(this.model) + '"' +
        ' modelName="' + escapeXml(this.model) + '"' +
        ' brand="' + escapeXml(this.brand) + '"' +
        ' volume="' + escapeXml(this.volume) + '"' +
        ' mute="' + (this.mute ? '1' : '0') + '"' +
        ' schemaVersion="34"/>'
    ].join('\n');
  };

  MockBluOSServer.prototype.getStatusXml = function () {
    var track = this.getCurrentTrack();
    var artworkUrl = resolveDemoArtworkUrl(track);
    return [
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<status etag="' + escapeXml(this.etag) + '">',
      '  <album>' + escapeXml(track.album) + '</album>',
      '  <artist>' + escapeXml(track.artist) + '</artist>',
      '  <canMovePlayback>1</canMovePlayback>',
      '  <canSeek>1</canSeek>',
      '  <image>' + escapeXml(artworkUrl) + '</image>',
      '  <mid>1</mid>',
      '  <mute>' + (this.mute ? '1' : '0') + '</mute>',
      '  <name>' + escapeXml(track.title) + '</name>',
      '  <quality>' + escapeXml(track.quality) + '</quality>',
      (track.streamFormat ? '  <streamFormat>' + escapeXml(track.streamFormat) + '</streamFormat>' : ''),
      '  <secs>' + escapeXml(this.secs) + '</secs>',
      '  <service>' + escapeXml(track.service) + '</service>',
      '  <serviceName>' + escapeXml(track.service) + '</serviceName>',
      '  <song>' + escapeXml(this.trackIndex) + '</song>',
      '  <state>' + escapeXml(this.state) + '</state>',
      '  <title1>' + escapeXml(track.title) + '</title1>',
      '  <title2>' + escapeXml(track.artist) + '</title2>',
      '  <title3>' + escapeXml(track.album) + '</title3>',
      '  <totlen>' + escapeXml(track.totlen) + '</totlen>',
      '  <volume>' + escapeXml(this.volume) + '</volume>',
      '  <year>' + escapeXml(track.year) + '</year>',
      '</status>'
    ].join('\n');
  };

  MockBluOSServer.prototype._matchesUrl = function (urlStr) {
    try {
      var parsed = new URL(urlStr, 'http://localhost');
      var host = parsed.hostname.toLowerCase();
      return this.hosts.indexOf(host) !== -1 ? parsed : null;
    } catch (_err) {
      return null;
    }
  };

  MockBluOSServer.prototype._waitForLongPoll = function (holdMs, signal) {
    var self = this;
    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError());
    }
    return new Promise(function (resolve, reject) {
      var settled = false;
      var timerId = null;

      function cleanup() {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        var idx = self._waiters.indexOf(entry);
        if (idx !== -1) {
          self._waiters.splice(idx, 1);
        }
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      }

      function resolveNow() {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      }

      function onAbort() {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(makeAbortError());
      }

      var entry = { resolveNow: resolveNow };
      self._waiters.push(entry);

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort);
      }

      timerId = setTimeout(resolveNow, holdMs);
      if (timerId && typeof timerId.unref === 'function') {
        timerId.unref();
      }
    });
  };

  MockBluOSServer.prototype.handleRequest = async function (urlObj, options) {
    var opts = options || {};
    var signal = opts.signal;
    if (signal && signal.aborted) {
      throw makeAbortError();
    }

    var path = urlObj.pathname;
    var params = urlObj.searchParams;

    if (path === '/SyncStatus') {
      return createResponse(200, 'application/xml; charset=utf-8', this.getSyncStatusXml());
    }

    if (path === '/Status') {
      var reqEtag = params.get('etag');
      if (reqEtag !== null && reqEtag !== '' && reqEtag === String(this.etag)) {
        var timeoutSec = Number(params.get('timeout') || 0);
        var holdMs = timeoutSec > 0
          ? Math.min(timeoutSec * 1000, this.longPollHoldMs)
          : this.longPollHoldMs;
        await this._waitForLongPoll(holdMs, signal);
      }
      return createResponse(200, 'application/xml; charset=utf-8', this.getStatusXml());
    }

    if (path === '/Pause') {
      if (params.get('toggle') === '1') {
        this.state = (this.state === 'play' || this.state === 'stream') ? 'pause' : 'play';
      } else {
        this.state = 'pause';
      }
      this.notifyChange();
      return createResponse(
        200,
        'application/xml; charset=utf-8',
        '<state>' + escapeXml(this.state) + '</state>'
      );
    }

    if (path === '/Play') {
      var seekParam = params.get('seek');
      var idParam = params.get('id');
      if (idParam !== null && idParam !== '') {
        var nextIdx = Number(idParam);
        if (Number.isFinite(nextIdx) && nextIdx >= 0 && nextIdx < this.tracks.length) {
          this.trackIndex = Math.floor(nextIdx);
          this.secs = 0;
          this.state = 'play';
        }
      } else if (seekParam !== null && seekParam !== '') {
        var track = this.getCurrentTrack();
        var totlen = track && typeof track.totlen === 'number' ? track.totlen : 200;
        var seekVal = Number(seekParam);
        if (Number.isFinite(seekVal)) {
          this.secs = Math.max(0, Math.min(totlen, Math.floor(seekVal)));
        }
      } else {
        this.state = 'play';
      }
      this.notifyChange();
      return createResponse(
        200,
        'application/xml; charset=utf-8',
        '<state>' + escapeXml(this.state) + '</state>'
      );
    }

    if (path === '/Skip') {
      this.trackIndex = (this.trackIndex + 1) % this.tracks.length;
      this.secs = 0;
      this.notifyChange();
      return createResponse(
        200,
        'application/xml; charset=utf-8',
        '<id>' + escapeXml(this.trackIndex) + '</id>'
      );
    }

    if (path === '/Back') {
      if (this.secs > 3) {
        this.secs = 0;
      } else {
        this.trackIndex = (this.trackIndex - 1 + this.tracks.length) % this.tracks.length;
        this.secs = 0;
      }
      this.notifyChange();
      return createResponse(
        200,
        'application/xml; charset=utf-8',
        '<id>' + escapeXml(this.trackIndex) + '</id>'
      );
    }

    if (path === '/Volume') {
      var levelParam = params.get('level');
      if (levelParam !== null && levelParam !== '') {
        var lvl = Number(levelParam);
        if (Number.isFinite(lvl)) {
          this.volume = Math.max(0, Math.min(100, Math.round(lvl)));
        }
      }
      var muteParam = params.get('mute');
      if (muteParam !== null && muteParam !== '') {
        this.mute = muteParam === '1' || muteParam === 'true';
      }
      this.notifyChange();
      return createResponse(
        200,
        'application/xml; charset=utf-8',
        '<volume mute="' + (this.mute ? '1' : '0') + '">' + escapeXml(this.volume) + '</volume>'
      );
    }

    if (path === '/Artwork') {
      var idParam = params.get('id');
      var idx = idParam !== null && idParam !== '' ? Number(idParam) : this.trackIndex;
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.tracks.length) {
        idx = this.trackIndex;
      }
      var artTrack = this.tracks[idx] || this.getCurrentTrack();
      return createResponse(200, 'image/svg+xml; charset=utf-8', createArtworkSvg(artTrack));
    }

    return createResponse(404, 'text/plain; charset=utf-8', 'Not Found');
  };

  MockBluOSServer.prototype.createFetchHandler = function (baseFetch) {
    var self = this;
    var fallbackFetch = typeof baseFetch === 'function'
      ? baseFetch
      : (typeof fetch === 'function' ? fetch : (root && typeof root.fetch === 'function' ? root.fetch.bind(root) : null));

    return function (url, options) {
      var urlStr = typeof url === 'string' ? url : (url && url.url ? url.url : String(url));
      var parsed = self._matchesUrl(urlStr);
      if (parsed) {
        return self.handleRequest(parsed, options);
      }
      if (self._extraServers && self._extraServers.length > 0) {
        for (var i = 0; i < self._extraServers.length; i += 1) {
          var child = self._extraServers[i];
          var childParsed = child._matchesUrl(urlStr);
          if (childParsed) {
            return child.handleRequest(childParsed, options);
          }
        }
      }
      if (fallbackFetch) {
        return fallbackFetch(url, options);
      }
      return Promise.reject(new Error('No fetch handler available for external URL: ' + urlStr));
    };
  };

  function getMockExploreNode(kind, params) {
    var p = params || {};
    var MOCK_PEOPLE = {
      'nadia solberg': {
        kind: 'person',
        name: 'Nadia Solberg',
        subtitle: 'Norwegian Musician, Vocalist & Composer • Kestrel & Loom',
        role: p.role || 'Lead Vocals • Analog Poly-Synth',
        connectionSummary: 'Wrote and performed "Glass Harbor" on analog poly-synth for Northern Telemetry (2021).',
        bio: 'Nadia Solberg is the primary vocalist and keyboardist for Kestrel & Loom, known for intimate close-mic vocals and blending chamber rock with modular electronics. Outside the duo, she has released acclaimed solo electronic records (Clearwater Tape, Cold Lattice).',
        albums: [
          { title: 'Clearwater Tape', year: '2020', artist: 'Nadia Solberg', coverUrl: resolveDemoArtworkUrl({ title: 'Cold Lattice', artist: 'Nadia Solberg', album: 'Clearwater Tape', palette: ['#0f172a', '#1e293b', '#38bdf8'], coverAsset: './demo-assets/cover-clearwater-tape.jpg' }) },
          { title: 'Signal Drift', year: '2017', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Copper Wire', artist: 'Kestrel & Loom', album: 'Signal Drift', palette: ['#1e293b', '#334155', '#e2e8f0'], coverAsset: './demo-assets/cover-signal-drift.jpg' }) },
          { title: 'Afterglow Transit', year: '2023', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Paper Lanterns', artist: 'Kestrel & Loom', album: 'Afterglow Transit', palette: ['#3b0764', '#be123c', '#fbbf24'], coverAsset: './demo-assets/cover-afterglow-transit.jpg' }) }
        ],
        connections: [
          { name: 'Maren Lind', relation: 'Frequent Producer' },
          { name: 'Henrik Vale', relation: 'Bandmate (Kestrel & Loom)' },
          { name: 'Static Meridian', relation: 'Collaborator' }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      },
      'maren lind': {
        kind: 'person',
        name: 'Maren Lind',
        subtitle: 'Record Producer & Audio Engineer',
        role: p.role || 'Producer • Mix',
        connectionSummary: 'Produced and engineered Northern Telemetry, shaping its spliced vocal textures and analog warmth.',
        bio: 'Known for tactile quarter-inch tape mixes and natural room acoustics, Maren Lind has produced every Kestrel & Loom studio album since Signal Drift (2017), alongside records for Velvet Pier and Static Meridian.',
        albums: [
          { title: 'Signal Drift', year: '2017', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Copper Wire', artist: 'Kestrel & Loom', album: 'Signal Drift', palette: ['#1e293b', '#334155', '#e2e8f0'], coverAsset: './demo-assets/cover-signal-drift.jpg' }) },
          { title: 'Clearwater Tape', year: '2020', artist: 'Nadia Solberg', coverUrl: resolveDemoArtworkUrl({ title: 'Cold Lattice', artist: 'Nadia Solberg', album: 'Clearwater Tape', palette: ['#0f172a', '#1e293b', '#38bdf8'], coverAsset: './demo-assets/cover-clearwater-tape.jpg' }) },
          { title: 'Afterglow Transit', year: '2023', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Paper Lanterns', artist: 'Kestrel & Loom', album: 'Afterglow Transit', palette: ['#3b0764', '#be123c', '#fbbf24'], coverAsset: './demo-assets/cover-afterglow-transit.jpg' }) }
        ],
        connections: [
          { name: 'Nadia Solberg', relation: 'Frequent Collaborator' },
          { name: 'Henrik Vale', relation: 'Studio Partner' }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      },
      'henrik vale': {
        kind: 'person',
        name: 'Henrik Vale',
        subtitle: 'Multi-Instrumentalist & Synth Designer',
        role: p.role || 'Modular Synthesizer',
        connectionSummary: 'Provided modular synth programming and brass arrangements across Kestrel & Loom\'s Northern Telemetry.',
        bio: 'Co-founder and multi-instrumentalist of Kestrel & Loom, Henrik Vale also composes minimalist score pieces for independent Nordic cinema and builds custom analog filter banks.',
        albums: [
          { title: 'Signal Drift', year: '2017', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Copper Wire', artist: 'Kestrel & Loom', album: 'Signal Drift', palette: ['#1e293b', '#334155', '#e2e8f0'], coverAsset: './demo-assets/cover-signal-drift.jpg' }) },
          { title: 'Afterglow Transit', year: '2023', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Paper Lanterns', artist: 'Kestrel & Loom', album: 'Afterglow Transit', palette: ['#3b0764', '#be123c', '#fbbf24'], coverAsset: './demo-assets/cover-afterglow-transit.jpg' }) }
        ],
        connections: [
          { name: 'Nadia Solberg', relation: 'Bandmate' },
          { name: 'Maren Lind', relation: 'Producer' }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      },
      'clara okafor': {
        kind: 'person',
        name: 'Clara Okafor',
        subtitle: 'British Singer-Songwriter • Guest Vocalist',
        role: p.role || 'Vocals • Lyricist',
        connectionSummary: 'Wrote and sang "Cinder Waltz" for Velvet Pier\'s Low Tide Architecture (2019).',
        bio: 'Celebrated for her luminous alto phrasing in dream-pop group Harbor Choir, Clara Okafor also delivered signature guest vocal performances with Velvet Pier and Fjord Archive.',
        albums: [
          { title: 'Paper Lanterns', year: '2018', artist: 'Clara Okafor', coverUrl: resolveDemoArtworkUrl({ title: 'Rain on Slate', artist: 'Clara Okafor', album: 'Paper Lanterns', palette: ['#4c1d95', '#831843', '#f472b6'], coverAsset: './demo-assets/cover-paper-lanterns.jpg' }) }
        ],
        connections: [
          { name: 'Velvet Pier', relation: 'Collaborator' },
          { name: 'Harbor Choir', relation: 'Member of' }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      }
    };

    var MOCK_ALBUMS = {
      'signal drift': {
        kind: 'album',
        title: 'Signal Drift',
        artist: 'Kestrel & Loom',
        year: '2017',
        label: 'Fjordline Records',
        genre: 'Art Rock / Alternative',
        coverUrl: resolveDemoArtworkUrl({ title: 'Copper Wire', artist: 'Kestrel & Loom', album: 'Signal Drift', palette: ['#1e293b', '#334155', '#e2e8f0'], coverAsset: './demo-assets/cover-signal-drift.jpg' }),
        synopsis: 'Produced with Maren Lind inside a converted timber warehouse, Signal Drift paired layered guitars with tape loops and string quartets, laying the groundwork for Northern Telemetry.',
        tracks: [
          { number: '01', title: 'Copper Wire', durationSecs: 284 },
          { number: '02', title: 'Station Bell', durationSecs: 312 },
          { number: '04', title: 'Icebreaker', durationSecs: 264 },
          { number: '06', title: 'Night Ferry', durationSecs: 261 },
          { number: '10', title: 'Quiet Harbor', durationSecs: 229 }
        ],
        personnel: [
          { name: 'Nadia Solberg', roles: ['Vocals', 'Guitar', 'Piano'] },
          { name: 'Henrik Vale', roles: ['Synthesizer', 'Strings'] },
          { name: 'Maren Lind', roles: ['Producer', 'Engineer'] }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      },
      'afterglow transit': {
        kind: 'album',
        title: 'Afterglow Transit',
        artist: 'Kestrel & Loom',
        year: '2023',
        label: 'Fjordline Records',
        genre: 'Art Rock',
        coverUrl: resolveDemoArtworkUrl({ title: 'Paper Lanterns', artist: 'Kestrel & Loom', album: 'Afterglow Transit', palette: ['#3b0764', '#be123c', '#fbbf24'], coverAsset: './demo-assets/cover-afterglow-transit.jpg' }),
        synopsis: 'Famed for its organic warmth and live-room immediacy, Afterglow Transit reunited Kestrel & Loom with producer Maren Lind for ten tightly sculpted songs.',
        tracks: [
          { number: '01', title: 'Northbound', durationSecs: 237 },
          { number: '03', title: 'Silver Rain', durationSecs: 255 },
          { number: '04', title: 'Paper Lanterns', durationSecs: 318 },
          { number: '08', title: 'Stillwater', durationSecs: 290 }
        ],
        personnel: [
          { name: 'Nadia Solberg', roles: ['Vocals', 'Guitar', 'Piano'] },
          { name: 'Henrik Vale', roles: ['Guitar', 'Modular Synth'] },
          { name: 'Maren Lind', roles: ['Producer', 'Mix'] }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      },
      'clearwater tape': {
        kind: 'album',
        title: 'Clearwater Tape',
        artist: 'Nadia Solberg',
        year: '2020',
        label: 'Fjordline Records',
        genre: 'Electronic',
        coverUrl: resolveDemoArtworkUrl({ title: 'Cold Lattice', artist: 'Nadia Solberg', album: 'Clearwater Tape', palette: ['#0f172a', '#1e293b', '#38bdf8'], coverAsset: './demo-assets/cover-clearwater-tape.jpg' }),
        synopsis: 'Nadia Solberg\'s solo album, sculpted from drum-machine patterns, upright piano fragments, and analog synths with longtime producer Maren Lind.',
        tracks: [
          { number: '01', title: 'Clearwater', durationSecs: 295 },
          { number: '04', title: 'Cold Lattice', durationSecs: 289 },
          { number: '06', title: 'Winter Pier', durationSecs: 278 }
        ],
        personnel: [
          { name: 'Nadia Solberg', roles: ['Vocals', 'Electronics', 'Piano'] },
          { name: 'Maren Lind', roles: ['Producer', 'Additional Instrumentation'] }
        ],
        source: 'demo',
        sourceLabel: 'Demo Mode'
      }
    };

    if (kind === 'track') {
      var trTitle = String(p.trackTitle || p.title || '').trim() || 'Demo Track';
      var trArtist = String(p.artist || '').trim() || 'Kestrel & Loom';
      var trAlbumName = String(p.album || '').trim();
      var trLower = trTitle.toLowerCase();
      var baseAlbum = null;

      if (trAlbumName && MOCK_ALBUMS[trAlbumName.toLowerCase()]) {
        baseAlbum = MOCK_ALBUMS[trAlbumName.toLowerCase()];
      } else if (trLower === 'sodium rain') {
        baseAlbum = Object.assign({}, MOCK_ALBUMS['signal drift'], {
          title: 'Northern Telemetry',
          artist: 'Kestrel & Loom',
          year: '2021',
          coverUrl: resolveDemoArtworkUrl({ title: 'Sodium Rain', artist: 'Kestrel & Loom', album: 'Northern Telemetry', coverAsset: './demo-assets/cover-northern-telemetry.jpg' }),
          tracks: [
            { number: '01', title: 'Glass Harbor', durationSecs: 268 },
            { number: '02', title: 'Sodium Rain', durationSecs: 245 },
            { number: '03', title: 'Harbor Lights', durationSecs: 291 }
          ]
        });
      } else if (trLower === 'beacon nine') {
        baseAlbum = Object.assign({}, MOCK_ALBUMS['afterglow transit'], {
          coverUrl: resolveDemoArtworkUrl({ title: 'Beacon Nine', artist: 'Kestrel & Loom', album: 'Afterglow Transit', coverAsset: './demo-assets/cover-afterglow-transit.jpg' }),
          tracks: [
            { number: '01', title: 'Northbound', durationSecs: 237 },
            { number: '02', title: 'Beacon Nine', durationSecs: 274 },
            { number: '04', title: 'Paper Lanterns', durationSecs: 318 }
          ]
        });
      } else if (trAlbumName) {
        baseAlbum = {
          title: trAlbumName,
          artist: trArtist,
          year: '2021',
          label: 'Demo Catalog',
          genre: 'Electronic / Alternative',
          coverUrl: createArtworkDataUrl({ title: trTitle, artist: trArtist, album: trAlbumName }),
          synopsis: 'Demo Mode liner-notes preview for "' + trAlbumName + '" by ' + trArtist + '.',
          tracks: [{ number: '01', title: trTitle, durationSecs: 245 }],
          personnel: [{ name: trArtist, roles: ['Primary Artist'] }, { name: 'Maren Lind', roles: ['Producer'] }]
        };
      }

      var matchedDur = null;
      if (baseAlbum && Array.isArray(baseAlbum.tracks)) {
        for (var ti = 0; ti < baseAlbum.tracks.length; ti += 1) {
          if (String(baseAlbum.tracks[ti].title || '').toLowerCase() === trLower) {
            matchedDur = baseAlbum.tracks[ti].durationSecs;
            break;
          }
        }
      }

      return {
        kind: 'track',
        title: trTitle,
        artist: trArtist,
        year: (baseAlbum && baseAlbum.year) || '2021',
        durationSecs: matchedDur || 245,
        coverUrl: String(p.knownImageUrl || (baseAlbum && baseAlbum.coverUrl) || createArtworkDataUrl({ title: trTitle, artist: trArtist, album: trAlbumName || trTitle })),
        connectionSummary: String(p.knownSummary || (p.contextTrack && p.contextTrack.title ? ('Recommended from "' + p.contextTrack.title + '".') : '')),
        trackAbout: '"' + trTitle + '" is a Demo Mode track highlight pairing warm analog textures with close-mic vocal phrasing.',
        songwriters: [trArtist],
        credits: (baseAlbum && Array.isArray(baseAlbum.personnel)) ? baseAlbum.personnel.slice() : [{ name: trArtist, roles: ['Primary Artist'] }],
        creditsScope: 'track',
        parentAlbum: baseAlbum ? {
          title: baseAlbum.title,
          artist: baseAlbum.artist,
          year: baseAlbum.year || '',
          label: baseAlbum.label || '',
          genre: baseAlbum.genre || '',
          coverUrl: baseAlbum.coverUrl || '',
          synopsis: baseAlbum.synopsis || '',
          tracks: Array.isArray(baseAlbum.tracks) ? baseAlbum.tracks.slice() : [],
          releaseGroupId: ''
        } : null,
        loadingDetails: false,
        source: 'demo',
        sourceLabel: 'Demo Mode'
      };
    }

    if (kind === 'album') {
      var albName = String(p.album || '').trim();
      var albKey = albName.toLowerCase();
      if (MOCK_ALBUMS[albKey]) {
        return Object.assign({}, MOCK_ALBUMS[albKey], { highlightTrack: p.trackTitle || '' });
      }
      var trackName = String(p.trackTitle || '').trim();
      var artName = String(p.artist || '').trim();
      if (trackName.toLowerCase() === 'sodium rain' || trackName.toLowerCase() === 'beacon nine') {
        var shortcutCover = trackName === 'Sodium Rain'
          ? './demo-assets/cover-northern-telemetry.jpg'
          : './demo-assets/cover-afterglow-transit.jpg';
        return Object.assign({}, MOCK_ALBUMS['signal drift'], {
          title: trackName === 'Sodium Rain' ? 'Northern Telemetry' : 'Afterglow Transit',
          artist: 'Kestrel & Loom',
          year: trackName === 'Sodium Rain' ? '2021' : '2023',
          coverUrl: resolveDemoArtworkUrl({ title: trackName, artist: 'Kestrel & Loom', album: trackName === 'Sodium Rain' ? 'Northern Telemetry' : 'Afterglow Transit', coverAsset: shortcutCover }),
          highlightTrack: trackName
        });
      }
      return {
        kind: 'album',
        title: albName || trackName || 'Demo Release',
        artist: artName || 'Demo Artist',
        year: '2021',
        label: 'Demo Catalog',
        genre: 'Electronic / Alternative',
        coverUrl: createArtworkDataUrl({ title: trackName || albName, artist: artName, album: albName || trackName }),
        synopsis: 'Demo Mode liner-notes preview for "' + (albName || trackName || 'Release') + '"' + (artName ? (' by ' + artName) : '') + '.',
        tracks: trackName ? [{ number: '01', title: trackName, durationSecs: 245 }] : [],
        personnel: artName ? [{ name: artName, roles: ['Primary Artist'] }, { name: 'Maren Lind', roles: ['Producer'] }] : [],
        highlightTrack: trackName,
        source: 'demo',
        sourceLabel: 'Demo Mode'
      };
    }

    var personName = String(p.name || '').trim();
    var pKey = personName.toLowerCase();
    if (MOCK_PEOPLE[pKey]) {
      return Object.assign({}, MOCK_PEOPLE[pKey], {
        role: p.role || MOCK_PEOPLE[pKey].role
      });
    }
    return {
      kind: 'person',
      name: personName || 'Demo Collaborator',
      subtitle: p.role || 'Session Musician & Artist',
      role: p.role || '',
      connectionSummary: p.knownSummary || (p.contextTrack && p.contextTrack.title ? ('Connected to "' + p.contextTrack.title + '".') : ''),
      bio: personName + ' is featured in Demo Mode exploration. Connect a real BluOS player to fetch full Wikipedia biographies and live MusicBrainz discographies.',
      albums: [
        { title: 'Signal Drift', year: '2017', artist: 'Kestrel & Loom', coverUrl: resolveDemoArtworkUrl({ title: 'Signal Drift', artist: 'Kestrel & Loom', album: 'Signal Drift', coverAsset: './demo-assets/cover-signal-drift.jpg' }) }
      ],
      connections: [
        { name: 'Maren Lind', relation: 'Producer' },
        { name: 'Nadia Solberg', relation: 'Collaborator' }
      ],
      source: 'demo',
      sourceLabel: 'Demo Mode'
    };
  }

  var MockBluOS = {
    MOCK_TRACKS: MOCK_TRACKS,
    MOCK_PLAYERS: MOCK_PLAYERS,
    MockBluOSServer: MockBluOSServer,
    getMockMetadata: getMockMetadata,
    getMockExploreNode: getMockExploreNode,
    createArtworkSvg: createArtworkSvg,
    createArtworkDataUrl: createArtworkDataUrl
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.MockBluOS = MockBluOS;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = MockBluOS;
  }
})(typeof window !== 'undefined' ? window : globalThis);
