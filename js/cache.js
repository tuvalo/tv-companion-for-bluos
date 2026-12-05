/**
 * @fileoverview TTL-aware IndexedDB cache with automatic in-memory fallback.
 *
 * Responsibilities:
 * - Persists external metadata responses keyed by `<section>:v<ver>::<artist>::<album>::<title>`.
 * - Falls back seamlessly to an in-memory `Map` when IndexedDB is unavailable or
 *   blocked (e.g., Node.js unit tests or restricted browser contexts).
 * - Uses IndexedDB key cursors (`openKeyCursor`) during `pruneExpired` so obsolete
 *   version keys and expired entries are deleted without deserializing large values.
 *
 * Dependencies: None.
 * Exports: `window.BluOSTV.Cache` (`TTLIndexedDBCache`, `buildTrackCacheKey`)
 */
(function (root) {
  'use strict';

  var DAY_MS = 24 * 60 * 60 * 1000;

  function normalizeKeyPart(part) {
    if (part === null || part === undefined) {
      return '';
    }
    var str = String(part);
    if (typeof str.normalize === 'function') {
      str = str.normalize('NFKC');
    }
    return str.trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function buildTrackCacheKey(prefix, artist, album, title) {
    return [
      normalizeKeyPart(prefix),
      normalizeKeyPart(artist),
      normalizeKeyPart(album),
      normalizeKeyPart(title)
    ].join('::');
  }

  /**
   * Persistent key/value cache backed by IndexedDB with an in-memory fallback.
   *
   * @constructor
   * @param {Object} [options]
   * @param {string} [options.dbName='bluos_tv_cache_v1']
   * @param {string} [options.storeName='metadata']
   * @param {function(): number} [options.nowFn] - Clock override for deterministic tests.
   * @param {IDBFactory|null} [options.indexedDB] - Explicit IndexedDB override (pass `null` to force memory mode).
   */
  function TTLIndexedDBCache(options) {
    var opts = options || {};
    this.dbName = opts.dbName || 'bluos_tv_cache_v1';
    this.storeName = opts.storeName || 'metadata';
    this.nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : function () { return Date.now(); };

    if (Object.prototype.hasOwnProperty.call(opts, 'indexedDB')) {
      this._indexedDB = opts.indexedDB;
    } else {
      try {
        this._indexedDB = root && root.indexedDB ? root.indexedDB : null;
      } catch (_err) {
        this._indexedDB = null;
      }
    }

    this._db = null;
    this._useMemory = !this._indexedDB;
    this._memory = new Map();
    this._initPromise = null;
  }

  TTLIndexedDBCache.prototype.init = function () {
    var self = this;
    if (self._initPromise) {
      return self._initPromise;
    }

    if (self._useMemory || !self._indexedDB || typeof self._indexedDB.open !== 'function') {
      self._useMemory = true;
      self._initPromise = Promise.resolve({ mode: 'memory' });
      return self._initPromise;
    }

    self._initPromise = new Promise(function (resolve) {
      try {
        var req = self._indexedDB.open(self.dbName, 1);
        req.onupgradeneeded = function (event) {
          var db = (event && event.target && event.target.result) || req.result;
          if (!db.objectStoreNames.contains(self.storeName)) {
            var store = db.createObjectStore(self.storeName, { keyPath: 'key' });
            store.createIndex('expiresAt', 'expiresAt', { unique: false });
          }
        };
        req.onsuccess = function (event) {
          self._db = (event && event.target && event.target.result) || req.result;
          resolve({ mode: 'indexeddb' });
        };
        req.onerror = function () {
          self._useMemory = true;
          self._db = null;
          resolve({ mode: 'memory' });
        };
        req.onblocked = function () {
          self._useMemory = true;
          self._db = null;
          resolve({ mode: 'memory' });
        };
      } catch (_err) {
        self._useMemory = true;
        self._db = null;
        resolve({ mode: 'memory' });
      }
    });

    return self._initPromise;
  };

  TTLIndexedDBCache.prototype._deleteKeyIdb = function (key) {
    var self = this;
    return new Promise(function (resolve) {
      if (!self._db) {
        resolve();
        return;
      }
      try {
        var tx = self._db.transaction(self.storeName, 'readwrite');
        var store = tx.objectStore(self.storeName);
        store.delete(key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
        tx.onabort = function () { resolve(); };
      } catch (_err) {
        resolve();
      }
    });
  };

  TTLIndexedDBCache.prototype.get = function (key) {
    var self = this;
    var normKey = String(key);
    return self.init().then(function () {
      var now = self.nowFn();
      if (self._useMemory || !self._db) {
        var memEntry = self._memory.get(normKey);
        if (!memEntry) {
          return null;
        }
        if (memEntry.expiresAt <= now) {
          self._memory.delete(normKey);
          return null;
        }
        return memEntry.value;
      }

      return new Promise(function (resolve) {
        try {
          var tx = self._db.transaction(self.storeName, 'readonly');
          var store = tx.objectStore(self.storeName);
          var req = store.get(normKey);
          req.onsuccess = function () {
            var entry = req.result;
            if (!entry) {
              resolve(null);
              return;
            }
            if (entry.expiresAt <= now) {
              self._deleteKeyIdb(normKey).then(function () {
                resolve(null);
              });
              return;
            }
            resolve(entry.value);
          };
          req.onerror = function () {
            var fallback = self._memory.get(normKey);
            if (!fallback || fallback.expiresAt <= now) {
              resolve(null);
            } else {
              resolve(fallback.value);
            }
          };
        } catch (_err) {
          resolve(null);
        }
      });
    });
  };

  TTLIndexedDBCache.prototype.set = function (key, value, ttlDays) {
    var self = this;
    var normKey = String(key);
    var days = (typeof ttlDays === 'number' && Number.isFinite(ttlDays)) ? ttlDays : 30;
    return self.init().then(function () {
      var now = self.nowFn();
      var record = {
        key: normKey,
        value: value,
        createdAt: now,
        expiresAt: now + (days * DAY_MS)
      };

      if (self._useMemory || !self._db) {
        self._memory.set(normKey, record);
        return record;
      }

      return new Promise(function (resolve) {
        var attemptPut = function (allowRetry) {
          try {
            var tx = self._db.transaction(self.storeName, 'readwrite');
            var store = tx.objectStore(self.storeName);
            store.put(record);
            tx.oncomplete = function () {
              resolve(record);
            };
            tx.onerror = function (event) {
              var err = (event && event.target && event.target.error) || tx.error;
              if (allowRetry && err && err.name === 'QuotaExceededError') {
                self.pruneExpired().then(function () {
                  attemptPut(false);
                });
                return;
              }
              self._memory.set(normKey, record);
              resolve(record);
            };
          } catch (_err) {
            self._memory.set(normKey, record);
            resolve(record);
          }
        };
        attemptPut(true);
      });
    });
  };

  TTLIndexedDBCache.prototype.pruneExpired = function (options) {
    var self = this;
    var opts = options || {};
    var shouldPruneKey = typeof opts.shouldPruneKey === 'function' ? opts.shouldPruneKey : null;
    return self.init().then(function () {
      var now = self.nowFn();
      var removed = 0;

      if (self._useMemory || !self._db) {
        self._memory.forEach(function (entry, k) {
          var isExpired = !entry || entry.expiresAt <= now;
          var isObsolete = Boolean(shouldPruneKey && shouldPruneKey(k));
          if (isExpired || isObsolete) {
            self._memory.delete(k);
            removed += 1;
          }
        });
        return removed;
      }

      return new Promise(function (resolve) {
        try {
          var tx = self._db.transaction(self.storeName, 'readwrite');
          var store = tx.objectStore(self.storeName);
          var deletedKeys = Object.create(null);

          function markAndDeleteKey(rawKey) {
            if (rawKey === undefined || rawKey === null) {
              return;
            }
            var kStr = String(rawKey);
            if (!deletedKeys[kStr]) {
              deletedKeys[kStr] = true;
              store.delete(rawKey);
              removed += 1;
            }
          }

          var keyRangeCtor = typeof IDBKeyRange !== 'undefined'
            ? IDBKeyRange
            : (root && root.IDBKeyRange ? root.IDBKeyRange : null);
          var hasExpiresIndex = Boolean(
            store.indexNames &&
            (typeof store.indexNames.contains === 'function'
              ? store.indexNames.contains('expiresAt')
              : Array.prototype.indexOf.call(store.indexNames, 'expiresAt') !== -1)
          );
          var canUseKeyCursors = Boolean(
            hasExpiresIndex &&
            keyRangeCtor &&
            typeof keyRangeCtor.upperBound === 'function' &&
            typeof store.openKeyCursor === 'function'
          );

          if (canUseKeyCursors) {
            var startVersionKeySweep = function () {
              if (!shouldPruneKey) {
                return;
              }
              var keyReq = store.openKeyCursor();
              keyReq.onsuccess = function (ev) {
                var kCursor = (ev && ev.target && ev.target.result) || keyReq.result;
                if (!kCursor) {
                  return;
                }
                if (kCursor.key !== undefined && shouldPruneKey(String(kCursor.key))) {
                  markAndDeleteKey(kCursor.key);
                }
                kCursor.continue();
              };
            };

            // 1) Sweep only expired records via expiresAt index key cursor (never reads record.value)
            var expIndex = store.index('expiresAt');
            if (expIndex && typeof expIndex.openKeyCursor === 'function') {
              var expReq = expIndex.openKeyCursor(keyRangeCtor.upperBound(now));
              expReq.onsuccess = function (event) {
                var expCursor = (event && event.target && event.target.result) || expReq.result;
                if (!expCursor) {
                  // 2) Walk keys only for obsolete version pruning without deserializing values
                  startVersionKeySweep();
                  return;
                }
                markAndDeleteKey(expCursor.primaryKey);
                expCursor.continue();
              };
            } else {
              startVersionKeySweep();
            }
          } else {
            // Fallback for minimal IndexedDB mocks lacking openKeyCursor / IDBKeyRange
            var req = store.openCursor();
            req.onsuccess = function (event) {
              var cursor = (event && event.target && event.target.result) || req.result;
              if (!cursor) {
                return;
              }
              var entry = cursor.value;
              var key = entry && entry.key !== undefined ? entry.key : cursor.key;
              var isExpired = !entry || entry.expiresAt <= now;
              var isObsolete = Boolean(shouldPruneKey && key !== undefined && shouldPruneKey(String(key)));
              if (isExpired || isObsolete) {
                cursor.delete();
                removed += 1;
              }
              cursor.continue();
            };
          }

          tx.oncomplete = function () {
            resolve(removed);
          };
          tx.onerror = function () {
            resolve(removed);
          };
          tx.onabort = function () {
            resolve(removed);
          };
        } catch (_err) {
          resolve(removed);
        }
      });
    });
  };

  TTLIndexedDBCache.prototype.clearAll = function () {
    var self = this;
    return self.init().then(function () {
      self._memory.clear();
      if (self._useMemory || !self._db) {
        return;
      }
      return new Promise(function (resolve) {
        try {
          var tx = self._db.transaction(self.storeName, 'readwrite');
          var store = tx.objectStore(self.storeName);
          store.clear();
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { resolve(); };
        } catch (_err) {
          resolve();
        }
      });
    });
  };

  var Cache = {
    TTLIndexedDBCache: TTLIndexedDBCache,
    buildTrackCacheKey: buildTrackCacheKey
  };

  root.BluOSTV = root.BluOSTV || {};
  root.BluOSTV.Cache = Cache;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Cache;
  }
})(typeof window !== 'undefined' ? window : globalThis);
