/* Bon Temps Boards — shared app logic.
   Static site + Supabase (anon key only; the key is public by design, same
   pattern as Mana Radar / Harvest Tracker). No accounts, no GPS: visitors
   type their hometown, Nominatim geocodes it, pins go live immediately,
   comments wait for a moderator. */
(function () {
  "use strict";

  var SUPABASE_URL = "https://yumpoqjplcnrkzxrxner.supabase.co";
  var SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl1bXBvcWpwbGNucmt6eHJ4bmVyIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTY0MTMzODIsImV4cCI6MjExMTk4OTM4Mn0.agRPJhYX4c_4Svi7bskqhQZAOJv-nYFPGA07vN8LlfU";
  var EUNICE = { lat: 30.495, lon: -92.419 }; // Eunice, LA — home star + distance anchor

  /* Mainland US for the big display. Pins from anywhere else go in the
     "From farther away" side list; Alaska and Hawaii pins get small
     inset maps in the corner of the main map. */
  var US_BOUNDS = [[24, -126], [50, -66]]; // mainland US box
  var AK_BOUNDS = [[51, -180], [72, -129]]; // Alaska
  var HI_BOUNDS = [[18.5, -161], [22.5, -154.5]]; // Hawaii
  function isMainlandUS(pin) {
    var cc = (pin.country_code || "").toUpperCase();
    if (cc === "US") {
      var st = (pin.state_region || "").toLowerCase();
      return st !== "alaska" && st !== "hawaii";
    }
    if (cc) return false;
    // No country code stored — fall back to the geographic box.
    return pin.latitude >= 24 && pin.latitude <= 50 && pin.longitude >= -126 && pin.longitude <= -66;
  }
  function isAlaska(pin) {
    var cc = (pin.country_code || "").toUpperCase();
    if (cc === "US") return (pin.state_region || "").toLowerCase() === "alaska";
    if (cc) return false;
    return pin.latitude >= 51 && pin.latitude <= 72 && pin.longitude >= -180 && pin.longitude <= -129;
  }
  function isHawaii(pin) {
    var cc = (pin.country_code || "").toUpperCase();
    if (cc === "US") return (pin.state_region || "").toLowerCase() === "hawaii";
    if (cc) return false;
    return pin.latitude >= 18.5 && pin.latitude <= 22.5 && pin.longitude >= -161 && pin.longitude <= -154.5;
  }
  var sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

  /* ---------------- helpers ---------------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function haversineMi(lat1, lon1, lat2, lon2) {
    var R = 3958.8, dLat = (lat2 - lat1) * Math.PI / 180, dLon = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
  function fmtMi(mi) { return mi < 1 ? "hometown!" : Math.round(mi).toLocaleString("en-US") + " mi"; }
  function timeAgo(ts) {
    var s = Math.floor((Date.now() - new Date(ts).getTime()) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) { var m = Math.floor(s / 60); return m + " min ago"; }
    if (s < 86400) { var h = Math.floor(s / 3600); return h + " hr ago"; }
    var d = Math.floor(s / 86400); return d + (d === 1 ? " day ago" : " days ago");
  }
  function qs(name) {
    var m = new RegExp("[?&]" + name + "=([^&]*)").exec(window.location.search);
    return m ? decodeURIComponent(m[1].replace(/\+/g, " ")) : null;
  }
  function showError(msg) {
    var el = $("errorBox");
    if (el) { el.textContent = msg; el.classList.remove("hidden"); }
  }
  function hideError() {
    var el = $("errorBox");
    if (el) el.classList.add("hidden");
  }

  /* ---------------- word filter ----------------
     Light client-side guard for the obvious junk (spam links, ticket
     scalping, profanity). Real moderation is the approval queue — a
     moderator still sees anything that gets through.
     Plain words match on word boundaries only, so "hell" doesn't trip
     "Michelle" and "dick" doesn't trip "Dickinson". Phrases and
     link-like patterns still match anywhere. Place names skip the two
     mild words, so real towns like Hell, Michigan still work. */
  var BLOCKED = [
    "http://", "https://", "www.", ".com", "text me", "call me", "dm me",
    "free money", "crypto", "bitcoin", "cheap tickets", "selling tickets",
    "damn", "hell", "shit", "fuck", "bitch", "asshole", "bastard", "dick"
  ];
  var BLOCKED_MILD = { "damn": 1, "hell": 1 };
  function trippedFilter(text, forPlace) {
    var t = String(text || "").toLowerCase();
    for (var i = 0; i < BLOCKED.length; i++) {
      var w = BLOCKED[i];
      if (forPlace && BLOCKED_MILD[w]) continue;
      if (/^[a-z]+$/.test(w)) {
        if (new RegExp("\\b" + w + "\\b").test(t)) return true;
      } else if (t.indexOf(w) !== -1) {
        return true;
      }
    }
    return false;
  }

  /* ---------------- Nominatim geocoding ----------------
     1 request/second per the usage policy: debounce input, then enforce a
     minimum gap between requests. Results are cached per query.
     Only real settlements can be picked — no counties, states,
     neighborhoods or businesses. US picks must have a state, so the
     label is always "Town, State". */
  var PLACE_TYPES = { city: 1, town: 1, village: 1, municipality: 1, hamlet: 1 };
  var geoCache = {};
  var lastGeoAt = 0;
  var geoTimer = null;
  function geocode(query, cb) {
    var q = String(query || "").trim();
    if (q.length < 2) { cb([]); return; }
    if (geoCache[q]) { cb(geoCache[q]); return; }
    clearTimeout(geoTimer);
    geoTimer = setTimeout(function () {
      var wait = 1100 - (Date.now() - lastGeoAt);
      setTimeout(function () {
        lastGeoAt = Date.now();
        fetch("https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=8&accept-language=en&q=" + encodeURIComponent(q), {
          headers: { "Accept": "application/json" }
        })
          .then(function (r) { return r.json(); })
          .then(function (rows) {
            var out = (rows || []).filter(function (r) {
              var t = String(r.addresstype || r.type || "").toLowerCase();
              return !!PLACE_TYPES[t];
            }).map(function (r) {
              var a = r.address || {};
              var town = a.city || a.town || a.village || a.municipality || a.hamlet || r.name;
              var state = a.state || "";
              var country = a.country || "";
              var cc = (a.country_code || "").toUpperCase();
              var label = cc === "US" && state ? town + ", " + state : town + ", " + country;
              return {
                label: label, town: town, state: state, country: country,
                country_code: cc, lat: parseFloat(r.lat), lon: parseFloat(r.lon),
                mi: haversineMi(EUNICE.lat, EUNICE.lon, parseFloat(r.lat), parseFloat(r.lon))
              };
            }).filter(function (x) {
              return x.town && x.country && (x.country_code !== "US" || x.state);
            });
            geoCache[q] = out;
            cb(out);
          })
          .catch(function () { cb([]); });
      }, Math.max(0, wait));
    }, 450);
  }

  /* ---------------- Supabase reads ---------------- */
  function loadBoard(slug) {
    return sb.from("boards")
      .select("*, editions(*, events(*))")
      .eq("slug", slug)
      .single()
      .then(function (res) {
        if (res.error) throw res.error;
        return res.data;
      });
  }
  function loadPins(boardId, limit) {
    return sb.from("pins")
      .select("*")
      .eq("board_id", boardId)
      .order("created_at", { ascending: false })
      .limit(limit || 500)
      .then(function (res) { if (res.error) throw res.error; return res.data || []; });
  }
  function loadApprovedComments(boardId, limit) {
    return sb.from("contributions")
      .select("*, pins(hometown, display_name)")
      .eq("board_id", boardId)
      .eq("status", "approved")
      .order("created_at", { ascending: false })
      .limit(limit || 20)
      .then(function (res) { if (res.error) throw res.error; return res.data || []; });
  }
  function loadAdSlots(boardId) {
    return sb.from("ad_slots")
      .select("*")
      .eq("board_id", boardId)
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .then(function (res) { if (res.error) throw res.error; return res.data || []; });
  }

  /* ---------------- Leaflet map ---------------- */
  function starSvg(fill, stroke, size) {
    var s = size || 22;
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24"><path d="M12 1.8l2.9 6.2 6.8.7-5.1 4.5 1.4 6.7L12 16.7 6 19.9l1.4-6.7L2.3 8.7l6.8-.7z" fill="' + fill + '" stroke="' + stroke + '" stroke-width="1"/></svg>';
  }
  function makeMap(elId, opts) {
    var map = L.map(elId, {
      zoomSnap: 0.25, zoomDelta: 0.5, minZoom: 2, maxZoom: 14,
      worldCopyJump: true, attributionControl: true
    });
    if (opts.bounds) {
      // Locked to the given region. A wide screen can't fit all of the
      // region's latitude and show nothing else, so fit the longitude
      // span to the width instead: the region fills the frame, and the
      // far north / far south sit just outside it (still reachable by
      // panning).
      var el = document.getElementById(elId);
      var lonSpan = opts.bounds[1][1] - opts.bounds[0][1];
      var w = (el && el.clientWidth) || 1200;
      var z = Math.log2(w / (lonSpan / 360 * 256));
      var centerLat = (opts.centerLat != null ? opts.centerLat : (opts.bounds[0][0] + opts.bounds[1][0]) / 2);
      var centerLon = (opts.bounds[0][1] + opts.bounds[1][1]) / 2;
      map.setView([centerLat, centerLon], z);
      map.setMinZoom(z);
      map.setMaxBounds(L.latLngBounds(
        [[opts.bounds[0][0] - 4, opts.bounds[0][1] - 8],
         [opts.bounds[1][0] + 4, opts.bounds[1][1] + 8]]));
    } else {
      map.setView([opts.lat || 25, opts.lon || -30], opts.zoom || 2.5);
    }
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }).addTo(map);
    // Green home star over Eunice.
    var home = L.marker([EUNICE.lat, EUNICE.lon], {
      icon: L.divIcon({ className: "pin-star", html: starSvg("#3ecf8e", "#06281a", 26), iconSize: [26, 26], iconAnchor: [13, 13] }),
      interactive: false, keyboard: false
    }).addTo(map);
    home.bindTooltip("EUNICE", { permanent: true, direction: "left", offset: [-14, 0], className: "mono" });
    return map;
  }
  function pinPopup(pin, approvedComment) {
    var name = pin.display_name ? esc(pin.display_name) : "A visitor";
    var html = "<div class='pin-popup'><b>" + name + "</b>" + esc(pin.hometown);
    if (approvedComment) html += "<div class='cmt'>&ldquo;" + esc(approvedComment) + "&rdquo;</div>";
    return html + "</div>";
  }
  function addPinMarker(map, pin, isNew, commentByPin) {
    var marker = L.marker([pin.latitude, pin.longitude], {
      icon: L.divIcon({
        className: "pin-star" + (isNew ? " new-pin" : ""),
        html: starSvg("#f2b01e", "#7a4d00", 20),
        iconSize: [20, 20], iconAnchor: [10, 10]
      })
    }).addTo(map);
    var cmt = commentByPin ? commentByPin[pin.id] : null;
    marker.bindPopup(pinPopup(pin, cmt));
    return marker;
  }

  /* ---------------- state outlines + inset maps (big display) -------- */
  var stateOutlines = null; // us-states.json, fetched once
  function loadStateOutlines() {
    if (stateOutlines) return Promise.resolve(stateOutlines);
    return fetch("us-states.json").then(function (r) { return r.json(); }).then(function (d) {
      stateOutlines = d; return d;
    }).catch(function () { return null; });
  }
  function addStateOutlines(map, onlyName) {
    if (!map || !stateOutlines) return;
    var data = onlyName
      ? { type: "FeatureCollection", features: stateOutlines.features.filter(function (f) { return f.properties && f.properties.name === onlyName; }) }
      : stateOutlines;
    L.geoJSON(data, {
      style: { color: "#7a6a9e", weight: 1.2, opacity: 0.85, fillOpacity: 0 },
      interactive: false
    }).addTo(map);
  }
  function makeInset(elId, bounds, stateName) {
    var m = L.map(elId, {
      zoomSnap: 0.25, zoomDelta: 0.5, attributionControl: false,
      zoomControl: false, scrollWheelZoom: false, doubleClickZoom: false,
      dragging: false, boxZoom: false, keyboard: false
    });
    var lonSpan = bounds[1][1] - bounds[0][1];
    var el = document.getElementById(elId);
    var w = (el && el.clientWidth) || 180;
    var z = Math.log2(w / (lonSpan / 360 * 256));
    m.setView([(bounds[0][0] + bounds[1][0]) / 2, (bounds[0][1] + bounds[1][1]) / 2], z);
    m.setMinZoom(z); m.setMaxZoom(z);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19 }).addTo(m);
    loadStateOutlines().then(function () { addStateOutlines(m, stateName); });
    return m;
  }

  /* ---------------- stats ---------------- */
  function computeStats(pins) {
    var states = {}, countries = {}, far = null, farMi = 0;
    pins.forEach(function (p) {
      if (p.country_code === "US" && p.state_region) states[p.state_region] = true;
      if (p.country_code) countries[p.country_code] = true;
      var mi = haversineMi(EUNICE.lat, EUNICE.lon, p.latitude, p.longitude);
      if (mi > farMi) { farMi = mi; far = p; }
    });
    return {
      pins: pins.length,
      states: Object.keys(states).length,
      countries: Object.keys(countries).length,
      far: far, farMi: farMi
    };
  }
  function renderStats(prefix, stats) {
    var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
    set(prefix + "Pins", stats.pins);
    set(prefix + "States", stats.states);
    set(prefix + "Countries", stats.countries);
    set(prefix + "Far", stats.far ? Math.round(stats.farMi).toLocaleString("en-US") + " mi" : "—");
    var lbl = $(prefix + "FarLbl");
    if (lbl) lbl.textContent = stats.far ? "Farthest · " + stats.far.hometown : "Farthest traveler";
  }
  function renderLatest(listEl, pins, limit) {
    if (!listEl) return;
    listEl.innerHTML = "";
    pins.slice(0, limit || 5).forEach(function (p) {
      var li = document.createElement("li");
      var left = document.createElement("span");
      var who = document.createElement("span"); who.className = "who"; who.textContent = p.display_name || "A visitor";
      var from = document.createElement("span"); from.className = "from"; from.textContent = " · " + p.hometown;
      left.appendChild(who); left.appendChild(from);
      var miles = document.createElement("span"); miles.className = "miles";
      miles.textContent = fmtMi(haversineMi(EUNICE.lat, EUNICE.lon, p.latitude, p.longitude));
      li.appendChild(left); li.appendChild(miles);
      listEl.appendChild(li);
    });
    if (!pins.length) {
      var empty = document.createElement("li");
      empty.textContent = "No pins yet — be the first on the map.";
      listEl.appendChild(empty);
    }
  }

  /* ================================================================ HOME */
  function initHome() {
    sb.from("boards")
      .select("*, editions(*, events(*))")
      .order("created_at", { ascending: true })
      .then(function (res) {
        var list = $("boardList");
        if (res.error) {
          if (list) list.innerHTML = "<p class='empty'>The boards are still being set up — check back in a bit.</p>";
          return;
        }
        var boards = res.data || [];
        if (!boards.length) {
          if (list) list.innerHTML = "<p class='empty'>No boards yet — the first one is on its way.</p>";
          return;
        }
        if (list) {
          list.innerHTML = "";
          boards.forEach(function (b) {
            var ed = b.editions || {};
            var ev = ed.events || {};
            var card = document.createElement("div");
            card.className = "card board-card";
            var dates = ed.starts_at && ed.ends_at
              ? new Date(ed.starts_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) +
                "–" + new Date(ed.ends_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
              : "";
            card.innerHTML =
              "<h3><a href='board.html?slug=" + encodeURIComponent(b.slug) + "'>" + esc(b.name) + "</a></h3>" +
              "<p>" + esc(ev.name || "") + (ed.name ? " · " + esc(ed.name) : "") + "</p>" +
              "<p>" + esc(b.tagline || "") + "</p>" +
              "<div class='meta'><span>" + esc(dates) + "</span><span class='mono' data-pins='" + b.id + "'>… pins</span>" +
              "<span><a href='display.html?board=" + encodeURIComponent(b.slug) + "'>Big display &rarr;</a></span>" +
              "<span><a href='console.html?board=" + encodeURIComponent(b.slug) + "'>Console &rarr;</a></span></div>";
            list.appendChild(card);
            // Pin count per board.
            sb.from("pins").select("id", { count: "exact", head: true }).eq("board_id", b.id)
              .then(function (c) {
                var el = card.querySelector("[data-pins]");
                if (el) el.textContent = (c.count || 0) + " pins";
              });
          });
        }
      });
  }

  /* =============================================================== BOARD */
  function initBoard() {
    var slug = qs("slug") || "eunice-mg27";
    var board = null, map = null, markers = {}, knownPins = {};
    var commentByPin = {};

    loadBoard(slug).then(function (b) {
      board = b;
      var ed = b.editions || {}, ev = ed.events || {};
      var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
      set("boardKicker", ev.name || "Bon Temps Boards");
      set("boardTitle", b.name);
      set("boardDates", (ed.starts_at && ed.ends_at)
        ? new Date(ed.starts_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) +
          "–" + new Date(ed.ends_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
        : "");
      set("boardSub", b.tagline || "");
      var disp = $("displayLink"); if (disp) disp.href = "display.html?board=" + encodeURIComponent(b.slug);
      var cons = $("consoleLink"); if (cons) cons.href = "console.html?board=" + encodeURIComponent(b.slug);
      map = makeMap("map", { lat: 28, lon: -30, zoom: 2.5 });
      refreshPins(true);
      setInterval(function () { refreshPins(false); }, 20000);
    }).catch(function (e) {
      showError("This board could not be loaded. It may still be setting up — try again in a minute. (" + (e.message || e) + ")");
    });

    function refreshPins(first) {
      if (!board) return;
      Promise.all([loadPins(board.id), loadApprovedComments(board.id, 50)])
        .then(function (pair) {
          var pins = pair[0], comments = pair[1];
          commentByPin = {};
          comments.forEach(function (c) { if (c.pin_id) commentByPin[c.pin_id] = c.text; });
          var fresh = [];
          pins.forEach(function (p) {
            if (!knownPins[p.id]) {
              knownPins[p.id] = true;
              if (map) {
                var m = addPinMarker(map, p, !first, commentByPin);
                markers[p.id] = m;
                if (!first) fresh.push(p);
              }
            }
          });
          renderStats("stat", computeStats(pins));
          renderLatest($("latestList"), pins, 5);
          renderWall(comments);
          var tick = $("tickerText");
          if (tick) {
            if (comments.length) {
              var c0 = comments[0];
              tick.textContent = (c0.author || "A visitor") + " from " + ((c0.pins && c0.pins.hometown) || "somewhere") + " — \u201C" + c0.text + "\u201D";
            } else if (pins.length) {
              var p0 = pins[0];
              tick.textContent = (p0.display_name || "A visitor") + " just checked in from " + p0.hometown + " — welcome to Eunice!";
            }
          }
        })
        .catch(function () { /* keep the last good state on a failed poll */ });
    }

    function renderWall(comments) {
      var wall = $("shoutWall");
      if (!wall) return;
      wall.innerHTML = "";
      var classes = ["n1", "n2", "n3", "n4", "n5", "n6"];
      comments.slice(0, 8).forEach(function (c, i) {
        var div = document.createElement("div");
        div.className = "note " + classes[i % classes.length];
        div.textContent = "\u201C" + c.text + "\u201D";
        var b = document.createElement("b");
        b.textContent = "— " + (c.author || "A visitor") + ((c.pins && c.pins.hometown) ? " · " + c.pins.hometown : "");
        div.appendChild(b);
        wall.appendChild(div);
      });
      var empty = $("wallEmpty");
      if (empty) empty.classList.toggle("hidden", comments.length > 0);
    }

    /* ---- check-in form ---- */
    var hometownInput = $("hometown"), suggestBox = $("suggestBox"),
        checkinBtn = $("checkinBtn"), picked = null;
    if (hometownInput) {
      hometownInput.addEventListener("input", function () {
        picked = null;
        if (checkinBtn) checkinBtn.disabled = true;
        var q = hometownInput.value;
        geocode(q, function (rows) {
          if (hometownInput.value.trim() !== q.trim()) return;
          suggestBox.innerHTML = "";
          if (!rows.length) { suggestBox.classList.remove("open"); return; }
          rows.forEach(function (r) {
            var btn = document.createElement("button");
            btn.type = "button"; btn.setAttribute("role", "option");
            var l = document.createElement("span"); l.textContent = r.label;
            var d = document.createElement("span"); d.className = "dist"; d.textContent = fmtMi(r.mi) + " away";
            btn.appendChild(l); btn.appendChild(d);
            btn.addEventListener("click", function () {
              picked = r;
              hometownInput.value = r.label;
              suggestBox.classList.remove("open");
              if (checkinBtn) checkinBtn.disabled = false;
            });
            suggestBox.appendChild(btn);
          });
          suggestBox.classList.add("open");
        });
      });
      hometownInput.addEventListener("focus", function () {
        if (hometownInput.value.trim().length >= 2) hometownInput.dispatchEvent(new Event("input"));
      });
      document.addEventListener("click", function (e) {
        if (!suggestBox.contains(e.target) && e.target !== hometownInput) suggestBox.classList.remove("open");
      });
    }
    var form = $("checkinForm");
    if (form) {
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (!board) return;
        hideError();
        if (!picked) { hometownInput.focus(); return; }
        var name = ($("visitorName").value || "").trim().slice(0, 24);
        var comment = ($("visitorNote").value || "").trim().slice(0, 140);
        if (name && trippedFilter(name)) {
          showError("Please pick a different name — that one isn't allowed on the board.");
          return;
        }
        if (trippedFilter(picked.label, true)) {
          showError("That place name isn't allowed — please pick another town.");
          return;
        }
        if (comment && trippedFilter(comment)) {
          showError("That note tripped the board's word filter — try rewording it without links or ticket talk.");
          return;
        }
        checkinBtn.disabled = true;
        checkinBtn.textContent = "Dropping your pin…";
        sb.from("pins").insert({
          board_id: board.id,
          hometown: picked.label,
          latitude: picked.lat,
          longitude: picked.lon,
          state_region: picked.state || null,
          country: picked.country || null,
          country_code: picked.country_code || null,
          display_name: name || null
        }).select().single().then(function (res) {
          if (res.error) throw res.error;
          var pin = res.data;
          var done = function () {
            var toast = $("phoneToast");
            var tt = $("toastText");
            if (tt) tt.textContent = (name ? name + ", look" : "Look") + " up at the big screen downtown — your star just landed on " + picked.label + "." +
              (comment ? " Your note will show once a moderator approves it." : "");
            if (toast) toast.classList.add("show");
            $("visitorName").value = ""; $("visitorNote").value = ""; hometownInput.value = "";
            picked = null;
            checkinBtn.disabled = true;
            checkinBtn.textContent = "Put me on the map";
            refreshPins(false);
          };
          if (comment) {
            sb.from("contributions").insert({
              board_id: board.id, pin_id: pin.id, type: "comment",
              text: comment, author: name || null, status: "pending"
            }).then(function () { done(); });
          } else {
            done();
          }
        }).catch(function (err) {
          showError("Your pin didn't go through — check your connection and try again. (" + (err.message || err) + ")");
          checkinBtn.disabled = false;
          checkinBtn.textContent = "Put me on the map";
        });
      });
    }
  }

  /* ============================================================= DISPLAY */
  function initDisplay() {
    var slug = qs("board") || "eunice-mg27";
    var board = null, map = null, knownPins = {}, adIdx = 0, ads = [];
    var akMap = null, hiMap = null, akKnown = {}, hiKnown = {};
    loadBoard(slug).then(function (b) {
      board = b;
      var ed = b.editions || {}, ev = ed.events || {};
      var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
      set("displayKicker", (ev.name || "") + (ed.starts_at && ed.ends_at
        ? " · " + new Date(ed.starts_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) +
          "–" + new Date(ed.ends_at + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : ""));
      set("displayTitle", b.name);
      var qr = $("qrImg");
      if (qr) {
        var url = window.location.origin + "/board.html?slug=" + encodeURIComponent(b.slug);
        qr.src = "https://api.qrserver.com/v1/create-qr-code/?size=140x140&margin=4&data=" + encodeURIComponent(url);
        qr.alt = "QR code to " + url;
      }
      var boardUrl = $("boardUrl");
      if (boardUrl) boardUrl.textContent = window.location.host + "/board.html?slug=" + b.slug;
      map = makeMap("displayMap", { bounds: US_BOUNDS, centerLat: 38 });
      loadStateOutlines().then(function () { addStateOutlines(map); });
      akMap = makeInset("akMap", AK_BOUNDS, "Alaska");
      hiMap = makeInset("hiMap", HI_BOUNDS, "Hawaii");
      refreshDisplay(true);
      setInterval(function () { refreshDisplay(false); }, 15000);
      loadAdSlots(board.id).then(function (slots) {
        ads = slots.length ? slots : [{
          sponsor_name: "Your Business Here",
          sponsor_text: "This display faces downtown foot traffic all five days — ask the festival office about sponsor slots."
        }];
        renderAds();
        setInterval(function () { adIdx = (adIdx + 1) % ads.length; renderAds(); }, 6000);
      }).catch(function () {
        // Board data not live yet (migration pending) — show the placeholder.
        ads = [{
          sponsor_name: "Your Business Here",
          sponsor_text: "This display faces downtown foot traffic all five days — ask the festival office about sponsor slots."
        }];
        renderAds();
      });
    }).catch(function (e) {
      var el = $("displayTitle");
      if (el) el.textContent = "Board is setting up…";
    });

    function renderAds() {
      var ad = ads[adIdx % ads.length];
      if (!ad) return;
      var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
      set("adName", ad.sponsor_name); set("adLine", ad.sponsor_text);
      var dots = $("adDots");
      if (dots) {
        dots.innerHTML = "";
        ads.forEach(function (_, i) {
          var d = document.createElement("i");
          if (i === adIdx % ads.length) d.className = "on";
          dots.appendChild(d);
        });
      }
    }
    var worldScrollTimer = null, worldPauseUntil = 0, worldSig = "";
    function renderWorldList(worldPins) {
      var wrap = $("worldListWrap"), list = $("worldList"), scroller = $("worldListScroll");
      if (!wrap || !list || !scroller) return;
      var sig = worldPins.map(function (p) { return p.id; }).join(",");
      if (sig === worldSig) return; // nothing changed — keep the scroll where it is
      worldSig = sig;
      if (!worldPins.length) {
        wrap.classList.add("hidden");
        if (worldScrollTimer) { clearInterval(worldScrollTimer); worldScrollTimer = null; }
        return;
      }
      wrap.classList.remove("hidden");
      list.innerHTML = "";
      worldPins.forEach(function (p) {
        var li = document.createElement("li");
        var who = document.createElement("span"); who.className = "who"; who.textContent = p.display_name || "A visitor";
        var from = document.createElement("span"); from.className = "from"; from.textContent = p.hometown;
        var miles = document.createElement("span"); miles.className = "miles";
        miles.textContent = fmtMi(haversineMi(EUNICE.lat, EUNICE.lon, p.latitude, p.longitude)) + " away";
        li.appendChild(who); li.appendChild(from); li.appendChild(miles);
        list.appendChild(li);
      });
      // Auto-scroll when the list is taller than its box: drift down
      // slowly, rest a moment at the top, then loop again.
      if (worldScrollTimer) { clearInterval(worldScrollTimer); worldScrollTimer = null; }
      scroller.scrollTop = 0;
      worldScrollTimer = setInterval(function () {
        if (Date.now() < worldPauseUntil) return;
        if (scroller.scrollHeight <= scroller.clientHeight + 1) return;
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) {
          worldPauseUntil = Date.now() + 2500;
          scroller.scrollTop = 0;
        } else {
          scroller.scrollTop += 1;
        }
      }, 50);
    }
    var displayFitWidth = 0;
    function fitDisplayMap() {
      // The map's width changes when the "From farther away" list
      // appears or disappears, and Leaflet doesn't notice on its own —
      // re-fit the mainland-US framing whenever the width moves.
      if (!map) return;
      var w = map.getContainer().clientWidth;
      if (!w || w === displayFitWidth) return;
      displayFitWidth = w;
      map.invalidateSize();
      var lonSpan = US_BOUNDS[1][1] - US_BOUNDS[0][1];
      var z = Math.log2(w / (lonSpan / 360 * 256));
      map.setView([38, -96], z);
      map.setMinZoom(z);
    }
    function refreshDisplay(first) {
      if (!board) return;
      Promise.all([loadPins(board.id), loadApprovedComments(board.id, 50)])
        .then(function (pair) {
          var pins = pair[0], comments = pair[1];
          var commentByPin = {};
          comments.forEach(function (c) { if (c.pin_id) commentByPin[c.pin_id] = c.text; });
          var usPins = [], akPins = [], hiPins = [], worldPins = [];
          pins.forEach(function (p) {
            if (isMainlandUS(p)) usPins.push(p);
            else if (isAlaska(p)) akPins.push(p);
            else if (isHawaii(p)) hiPins.push(p);
            else worldPins.push(p);
          });
          usPins.forEach(function (p) {
            if (!knownPins[p.id]) {
              knownPins[p.id] = true;
              if (map) addPinMarker(map, p, !first, commentByPin);
            }
          });
          akPins.forEach(function (p) {
            if (!akKnown[p.id]) {
              akKnown[p.id] = true;
              if (akMap) addPinMarker(akMap, p, !first, commentByPin);
            }
          });
          hiPins.forEach(function (p) {
            if (!hiKnown[p.id]) {
              hiKnown[p.id] = true;
              if (hiMap) addPinMarker(hiMap, p, !first, commentByPin);
            }
          });
          renderWorldList(worldPins);
          fitDisplayMap();
          renderStats("stat", computeStats(pins));
          renderLatest($("latestList"), pins, 5);
          var tick = $("tickerText");
          if (tick) {
            if (comments.length) {
              var c0 = comments[0];
              tick.textContent = (c0.author || "A visitor") + " from " + ((c0.pins && c0.pins.hometown) || "somewhere") + " — \u201C" + c0.text + "\u201D";
            } else if (pins.length) {
              var p0 = pins[0];
              tick.textContent = (p0.display_name || "A visitor") + " just checked in from " + p0.hometown + " — welcome to Eunice!";
            } else {
              tick.textContent = "The board is warming up…";
            }
          }
        })
        .catch(function () { /* keep the last good state on a failed poll */ });
    }
  }

  /* ============================================================= CONSOLE */
  function initConsole() {
    var slug = qs("board") || "eunice-mg27";
    var board = null, code = null;
    var codeKey = function () { return "btb_mod_" + (board ? board.id : slug); };

    loadBoard(slug).then(function (b) {
      board = b;
      var ed = b.editions || {}, ev = ed.events || {};
      var set = function (id, v) { var el = $(id); if (el) el.textContent = v; };
      set("consoleTitle", "Organizer console — " + b.name);
      set("consoleSub", (ev.name || "") + (ed.name ? " · " + ed.name : ""));
      var saved = null;
      try { saved = window.sessionStorage.getItem(codeKey()); } catch (e) { /* private mode */ }
      if (saved) tryUnlock(saved, true);
    }).catch(function (e) {
      showError("This board could not be loaded. It may still be setting up. (" + (e.message || e) + ")");
    });

    function tryUnlock(c, silent) {
      sb.rpc("verify_moderator_code", { p_board_id: board.id, p_code: c }).then(function (res) {
        if (res.error || !res.data) {
          if (!silent) showError("That code didn't work — check it and try again.");
          return;
        }
        code = c;
        try { window.sessionStorage.setItem(codeKey(), c); } catch (e) { /* private mode */ }
        $("unlockBox").classList.add("hidden");
        $("consoleBody").classList.remove("hidden");
        var err = $("errorBox"); if (err) err.classList.add("hidden");
        refreshConsole();
      });
    }
    var unlockForm = $("unlockForm");
    if (unlockForm) {
      unlockForm.addEventListener("submit", function (e) {
        e.preventDefault();
        var c = ($("modCode").value || "").trim();
        if (c) tryUnlock(c, false);
      });
    }
    var signOut = $("signOutBtn");
    if (signOut) signOut.addEventListener("click", function () {
      try { window.sessionStorage.removeItem(codeKey()); } catch (e) {}
      code = null;
      $("consoleBody").classList.add("hidden");
      $("unlockBox").classList.remove("hidden");
      $("modCode").value = "";
    });

    function refreshConsole() {
      if (!board || !code) return;
      // Pending queue.
      sb.rpc("get_pending_contributions", { p_board_id: board.id, p_code: code }).then(function (res) {
        var q = $("modQueue");
        if (!q) return;
        q.innerHTML = "";
        var items = res.data || [];
        $("modCount").textContent = items.length + (items.length === 1 ? " item" : " items") + " waiting";
        if (!items.length) {
          q.innerHTML = "<p class='empty'>Queue\u2019s clear. Nice work — the board is all caught up.</p>";
          return;
        }
        items.forEach(function (c) {
          var div = document.createElement("div");
          div.className = "mod-item";
          var body = document.createElement("div"); body.className = "mi-body";
          body.innerHTML = "<div class='mi-type'>Comment · Map board</div>" +
            "<div class='mi-text'>" + esc("\u201C" + c.text + "\u201D") + "</div>" +
            "<div class='mi-meta'>From " + esc(c.author || "a visitor") + " · " + esc(c.pin_hometown || "") + " · " + timeAgo(c.created_at) + "</div>";
          var acts = document.createElement("div"); acts.className = "mod-actions";
          var ok = document.createElement("button"); ok.className = "btn small approve"; ok.type = "button"; ok.textContent = "Approve";
          ok.addEventListener("click", function () {
            sb.rpc("approve_contribution", { p_board_id: board.id, p_contribution_id: c.id, p_code: code })
              .then(function () { refreshConsole(); });
          });
          var no = document.createElement("button"); no.className = "btn small danger"; no.type = "button"; no.textContent = "Remove";
          no.addEventListener("click", function () {
            sb.rpc("reject_contribution", { p_board_id: board.id, p_contribution_id: c.id, p_code: code })
              .then(function () { refreshConsole(); });
          });
          acts.appendChild(ok); acts.appendChild(no);
          div.appendChild(body); div.appendChild(acts);
          q.appendChild(div);
        });
      });
      // Recent pins.
      loadPins(board.id, 30).then(function (pins) {
        var list = $("pinList");
        if (!list) return;
        list.innerHTML = "";
        $("pinCount").textContent = pins.length + " most recent";
        if (!pins.length) { list.innerHTML = "<p class='empty'>No pins yet.</p>"; return; }
        pins.forEach(function (p) {
          var div = document.createElement("div");
          div.className = "mod-item";
          var body = document.createElement("div"); body.className = "mi-body";
          body.innerHTML = "<div class='mi-text'>" + esc(p.display_name || "A visitor") + " — " + esc(p.hometown) + "</div>" +
            "<div class='mi-meta'>" + timeAgo(p.created_at) + "</div>";
          var acts = document.createElement("div"); acts.className = "mod-actions";
          var del = document.createElement("button"); del.className = "btn small danger"; del.type = "button"; del.textContent = "Delete";
          del.addEventListener("click", function () {
            if (del.dataset.armed) {
              sb.rpc("delete_pin", { p_board_id: board.id, p_pin_id: p.id, p_code: code })
                .then(function () { refreshConsole(); });
            } else {
              del.dataset.armed = "1"; del.textContent = "Sure?";
              setTimeout(function () { del.dataset.armed = ""; del.textContent = "Delete"; }, 4000);
            }
          });
          acts.appendChild(del);
          div.appendChild(body); div.appendChild(acts);
          list.appendChild(div);
        });
      });
      // Moderators.
      sb.rpc("list_moderators", { p_board_id: board.id, p_code: code }).then(function (res) {
        var list = $("modList");
        if (!list) return;
        list.innerHTML = "";
        (res.data || []).forEach(function (m) {
          var div = document.createElement("div");
          div.className = "mod-item";
          var body = document.createElement("div"); body.className = "mi-body";
          body.innerHTML = "<div class='mi-text'>" + esc(m.name) + "</div>" +
            "<div class='mi-meta'>Moderator since " + new Date(m.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) + "</div>";
          var acts = document.createElement("div"); acts.className = "mod-actions";
          var del = document.createElement("button"); del.className = "btn small danger"; del.type = "button"; del.textContent = "Remove";
          del.addEventListener("click", function () {
            if (del.dataset.armed) {
              sb.rpc("remove_moderator", { p_board_id: board.id, p_code: code, p_name: m.name })
                .then(function (r) {
                  if (r.data === false) showError("Can't remove the last moderator — add another one first.");
                  refreshConsole();
                });
            } else {
              del.dataset.armed = "1"; del.textContent = "Sure?";
              setTimeout(function () { del.dataset.armed = ""; del.textContent = "Remove"; }, 4000);
            }
          });
          acts.appendChild(del);
          div.appendChild(body); div.appendChild(acts);
          list.appendChild(div);
        });
      });
      // Ad slots.
      sb.rpc("list_ad_slots", { p_board_id: board.id, p_code: code }).then(function (res) {
        var list = $("adList");
        if (!list) return;
        list.innerHTML = "";
        (res.data || []).forEach(function (a) {
          var div = document.createElement("div");
          div.className = "mod-item";
          var body = document.createElement("div"); body.className = "mi-body";
          body.innerHTML = "<div class='mi-text'>" + esc(a.sponsor_name) + "</div>" +
            "<div class='mi-meta'>" + esc(a.sponsor_text) + (a.is_active ? "" : " · paused") + "</div>";
          var acts = document.createElement("div"); acts.className = "mod-actions";
          var tog = document.createElement("button"); tog.className = "btn small"; tog.type = "button";
          tog.textContent = a.is_active ? "Pause" : "Resume";
          tog.addEventListener("click", function () {
            sb.rpc("set_ad_active", { p_board_id: board.id, p_code: code, p_ad_id: a.id, p_active: !a.is_active })
              .then(function () { refreshConsole(); });
          });
          var del = document.createElement("button"); del.className = "btn small danger"; del.type = "button"; del.textContent = "Delete";
          del.addEventListener("click", function () {
            if (del.dataset.armed) {
              sb.rpc("delete_ad_slot", { p_board_id: board.id, p_code: code, p_ad_id: a.id })
                .then(function () { refreshConsole(); });
            } else {
              del.dataset.armed = "1"; del.textContent = "Sure?";
              setTimeout(function () { del.dataset.armed = ""; del.textContent = "Delete"; }, 4000);
            }
          });
          acts.appendChild(tog); acts.appendChild(del);
          div.appendChild(body); div.appendChild(acts);
          list.appendChild(div);
        });
      });
      // History: past editions of this event, with pin counts per board.
      var ed = board.editions || {}, ev = ed.events || {};
      if (ev.id) {
        sb.from("editions").select("*, boards(*)").eq("event_id", ev.id).order("year", { ascending: false })
          .then(function (res) {
            var hist = $("historyList");
            if (!hist) return;
            hist.innerHTML = "";
            (res.data || []).forEach(function (edition) {
              (edition.boards || []).forEach(function (b) {
                var row = document.createElement("div");
                row.className = "board-row";
                row.innerHTML = "<div><div class='b-name'>" + esc(edition.name) + " — " + esc(b.name) + "</div>" +
                  "<div class='b-meta'>" + esc(edition.starts_at || "") + " to " + esc(edition.ends_at || "") +
                  (edition.is_current ? " · current board" : " · past edition — data kept") + "</div></div>" +
                  "<div class='b-count'><div class='n' data-count-for='" + b.id + "'>…</div><div class='l'>pins</div></div>";
                hist.appendChild(row);
                sb.from("pins").select("id", { count: "exact", head: true }).eq("board_id", b.id)
                  .then(function (c) {
                    var el = row.querySelector("[data-count-for]");
                    if (el) el.textContent = c.count || 0;
                  });
              });
            });
            if (!hist.children.length) hist.innerHTML = "<p class='empty'>No past editions yet.</p>";
          });
      }
    }

    var addModForm = $("addModForm");
    if (addModForm) {
      addModForm.addEventListener("submit", function (e) {
        e.preventDefault();
        var name = ($("newModName").value || "").trim();
        var newCode = ($("newModCode").value || "").trim();
        if (!name || newCode.length < 6) { showError("Give the moderator a name and a code of at least 6 characters."); return; }
        sb.rpc("add_moderator", { p_board_id: board.id, p_code: code, p_name: name, p_new_code: newCode })
          .then(function (res) {
            if (res.error || res.data === false) { showError("That moderator couldn't be added — the name may already exist."); return; }
            $("newModName").value = ""; $("newModCode").value = "";
            refreshConsole();
          });
      });
    }
    var addAdForm = $("addAdForm");
    if (addAdForm) {
      addAdForm.addEventListener("submit", function (e) {
        e.preventDefault();
        var name = ($("newAdName").value || "").trim();
        var text = ($("newAdText").value || "").trim();
        var link = ($("newAdLink").value || "").trim();
        if (!name || !text) { showError("A sponsor slot needs a name and a line of text."); return; }
        sb.rpc("add_ad_slot", { p_board_id: board.id, p_code: code, p_sponsor_name: name, p_sponsor_text: text, p_link_url: link || null })
          .then(function (res) {
            if (res.error || !res.data) { showError("That sponsor slot couldn't be added."); return; }
            $("newAdName").value = ""; $("newAdText").value = ""; $("newAdLink").value = "";
            refreshConsole();
          });
      });
    }
    var refreshBtn = $("refreshConsoleBtn");
    if (refreshBtn) refreshBtn.addEventListener("click", function () { refreshConsole(); });
  }

  /* ---------------- dispatch ---------------- */
  document.addEventListener("DOMContentLoaded", function () {
    var page = document.body.getAttribute("data-page");
    if (page === "home") initHome();
    else if (page === "board") initBoard();
    else if (page === "display") initDisplay();
    else if (page === "console") initConsole();
  });
})();
