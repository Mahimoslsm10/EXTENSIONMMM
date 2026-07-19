(function () {
  var _frozen = (typeof window._pkS !== "undefined" && window._pkS) ? window._pkS : null;
  var _cache = {
    checkedAt: 0,
    key: "",
    sessionId: "",
    valid: false
  };
  var CACHE_TTL_MS = 45000;
  var LICENSE_STORAGE_KEYS = [
    "ql_license_valid",
    "ql_license_key",
    "ql_session_id",
    "ql_user_name",
    "ql_expires_at",
    "ql_activated_at",
    "ql_license_status",
    "ql_validity_minutes"
  ];

  function hasRuntime() {
    return !!(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);
  }

  function normalizeStoredKey(value) {
    if (typeof resolveTeamLicenseKey === "function") {
      return resolveTeamLicenseKey(value || "");
    }
    return String(value || "").trim();
  }

  function readLocalLicenseState() {
    return new Promise(function (resolve) {
      if (!hasRuntime()) {
        return resolve({
          valid: false,
          key: "",
          sessionId: "",
          userName: "",
          expiresAt: null
        });
      }
      chrome.storage.local.get(LICENSE_STORAGE_KEYS, function (res) {
        resolve({
          valid: !!res.ql_license_valid,
          key: normalizeStoredKey(res.ql_license_key),
          sessionId: String(res.ql_session_id || ""),
          userName: String(res.ql_user_name || ""),
          expiresAt: res.ql_expires_at || null
        });
      });
    });
  }

  function writeLocalLicenseState(patch) {
    return new Promise(function (resolve) {
      if (!hasRuntime()) return resolve();
      chrome.storage.local.set(patch || {}, function () { resolve(); });
    });
  }

  function revokeLocalLicenseState() {
    return new Promise(function (resolve) {
      _invalidate();
      if (!hasRuntime()) return resolve();
      chrome.storage.local.remove(LICENSE_STORAGE_KEYS, function () { resolve(); });
    });
  }

  function resolveApiBase() {
    if (typeof LICENSE_API_BASE !== "undefined" && LICENSE_API_BASE) return String(LICENSE_API_BASE).replace(/\/$/, "");
    if (typeof POWERKITS_API_BASE !== "undefined" && POWERKITS_API_BASE) return POWERKITS_API_BASE;
    if (typeof GRINGOW_API_BASE !== "undefined" && GRINGOW_API_BASE) return GRINGOW_API_BASE;
    return "";
  }

  function resolveApiHeaders(extra) {
    var token = (typeof LICENSE_API_KEY !== "undefined" && LICENSE_API_KEY) ? String(LICENSE_API_KEY).trim() : "";
    var base = Object.assign({}, extra || {});
    if (token) {
      base["x-license-api-key"] = token;
      base.apikey = token;
    }
    return base;
  }

  function proxyValidateLicense(payload) {
    return new Promise(function (resolve, reject) {
      if (!hasRuntime()) return reject(new Error("Extension context invalidated"));

      chrome.runtime.sendMessage({
        action: "proxyFetch",
        url: resolveApiBase() + "/functions/v1/validate-license",
        method: "POST",
        headers: resolveApiHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload || {})
      }, function (resp) {
        if (chrome.runtime.lastError) {
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (!resp || !resp.ok) {
          var msg = (resp && resp.data && (resp.data.error_display || resp.data.message || resp.data.error)) || "License validation failed.";
          return reject(new Error(msg));
        }
        resolve(resp.data || {});
      });
    });
  }

  function resolveDeviceId() {
    if (typeof getHardwareFingerprint === "function") {
      return getHardwareFingerprint().catch(function () {
        return (typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now());
      });
    }
    return Promise.resolve((typeof crypto !== "undefined" && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()));
  }

  function localStateIsReady(state) {
    if (typeof INTERNAL_LICENSE_MODE !== "undefined" && INTERNAL_LICENSE_MODE) return true;
    return !!(state && state.valid && state.key);
  }

  function _invalidate() {
    _cache.checkedAt = 0;
    _cache.key = "";
    _cache.sessionId = "";
    _cache.valid = false;
  }

  async function _ensure(forceRefresh) {
    var local = await readLocalLicenseState();

    if (typeof INTERNAL_LICENSE_MODE !== "undefined" && INTERNAL_LICENSE_MODE) {
      _cache.checkedAt = Date.now();
      _cache.key = "INTERNAL";
      _cache.sessionId = local.sessionId || "";
      _cache.valid = true;
      return { allowed: true, valid: true, internal: true, session_id: _cache.sessionId };
    }

    if (!localStateIsReady(local)) {
      throw new Error("Activate your license key first.");
    }

    var cacheFresh = !forceRefresh && _cache.valid && _cache.key === local.key && (Date.now() - _cache.checkedAt) < CACHE_TTL_MS;
    if (cacheFresh) {
      return { allowed: true, valid: true, session_id: _cache.sessionId || local.sessionId };
    }

    var deviceId = await resolveDeviceId();
    var data = await proxyValidateLicense({
      license_key: local.key,
      session_id: local.sessionId || undefined,
      heartbeat: true,
      device_id: deviceId,
      max_devices: 2,
      device_limit: 2,
      allowed_devices: 2
    });

    if (!data || !data.valid) {
      var reason = (data && data.reason) ? data.reason : "invalid";
      var err = new Error((data && data.message) || "License is no longer active.");
      err.reason = reason;
      if (reason === "expired" || reason === "invalid" || reason === "revoked") {
        await revokeLocalLicenseState();
      }
      throw err;
    }

    var nextPatch = {
      ql_license_valid: true,
      ql_license_key: local.key,
      ql_session_id: data.session_id || local.sessionId || ""
    };
    if (typeof pkLicenseStoragePatch === "function") {
      Object.assign(nextPatch, pkLicenseStoragePatch(data));
    }
    await writeLocalLicenseState(nextPatch);

    _cache.checkedAt = Date.now();
    _cache.key = local.key;
    _cache.sessionId = nextPatch.ql_session_id;
    _cache.valid = true;
    return Object.assign({ allowed: true, valid: true }, data);
  }

  function _lockout(data, count) {
    var conflicts = Number(count || 0);
    var reason = data && data.reason ? String(data.reason) : "";

    if (reason === "expired" || reason === "invalid" || reason === "revoked") {
      return {
        lock: true,
        conflictCount: conflicts,
        reason: reason,
        message: (data && data.message) || "License validation failed."
      };
    }

    if (reason === "conflict" || reason === "device_mismatch") {
      conflicts += 1;
      return {
        lock: conflicts > 2,
        conflictCount: conflicts,
        reason: reason,
        message: (data && data.message) || "Session is active on another device."
      };
    }

    return { lock: false, conflictCount: conflicts };
  }

  async function _headers() {
    var state = await readLocalLicenseState();
    if (!localStateIsReady(state)) return {};
    var deviceId = await resolveDeviceId();
    return {
      "x-license-key": state.key,
      "x-session-id": state.sessionId || "",
      "x-device-id": deviceId
    };
  }

  function _ready() {
    if (typeof INTERNAL_LICENSE_MODE !== "undefined" && INTERNAL_LICENSE_MODE) return true;
    if (!hasRuntime()) return false;
    return !!_cache.valid;
  }

  function _define(name, fn) {
    try {
      if (_frozen && _frozen.lock) {
        _frozen.lock(name, fn);
      } else {
        Object.defineProperty(window, name, {
          configurable: false,
          writable: false,
          value: fn
        });
      }
    } catch (e) {}
  }

  _define("pkInvalidateAssertCache", _invalidate);
  _define("pkEnsureActiveLicense", _ensure);
  _define("pkRevokeLicenseStorage", revokeLocalLicenseState);
  _define("pkShouldLockoutFromValidation", _lockout);
  _define("pkLicenseUploadHeaders", _headers);
  _define("pkLocalLicenseReady", _ready);

  try {
    if (Object.freeze) {
      Object.freeze(window.pkInvalidateAssertCache);
      Object.freeze(window.pkEnsureActiveLicense);
      Object.freeze(window.pkRevokeLicenseStorage);
      Object.freeze(window.pkShouldLockoutFromValidation);
      Object.freeze(window.pkLicenseUploadHeaders);
      Object.freeze(window.pkLocalLicenseReady);
    }
  } catch (e) {}
})();
