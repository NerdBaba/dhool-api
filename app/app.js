/* Dhool TV app — guide + HLS/DASH player for webOS 4.3 (Chromium 53-safe). */
(function () {
  'use strict';

  var API_BASE = 'https://dhool-api.onrender.com';
  var CACHE_KEY = 'dhool.guide.v2';
  var COLS = 4;

  var KEYS = {
    LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, OK: 13,
    BACK: 461, BACK_WIN: 10009, ESC: 27,
    PLAY: 415, PAUSE: 19, REW: 412, FF: 417, STOP: 413
  };

  var CHANNEL_COLORS = {
    sun: '#ffc531',
    vijay: '#ff6161',
    zee: '#c77dff',
    sony: '#58a6ff'
  };

  function $(id) { return document.getElementById(id); }

  var el = {
    guideChipText: $('guideChipText'),
    channelTabs: $('channelTabs'),
    dayPills: $('dayPills'),
    stageKicker: $('stageKicker'),
    stageTitle: $('stageTitle'),
    stageMeta: $('stageMeta'),
    gridViewport: $('gridViewport'),
    epGrid: $('epGrid'),
    stateLayer: $('stateLayer'),
    footerStatus: $('footerStatus'),
    player: $('player'),
    video: $('video'),
    playerTitle: $('playerTitle'),
    playerSourceText: $('playerSourceText'),
    playerCenter: $('playerCenter'),
    playerSpinner: $('playerSpinner'),
    playerCenterTitle: $('playerCenterTitle'),
    playerCenterSub: $('playerCenterSub'),
    playerMsg: $('playerMsg'),
    progressBuf: $('progressBuf'),
    progressFill: $('progressFill'),
    curTime: $('curTime'),
    durTime: $('durTime')
  };

  var state = {
    data: null,
    view: 'loading', // loading | grid | error
    loadingText: 'Fetching today\'s episodes…',
    errorMessage: '',
    activeChannel: 'sun',
    activeDate: '',
    focusZone: 'top', // top | grid | retry
    topIndex: 0,
    gridIndex: 0,
    scrollRow: 0,
    fetching: false,
    reqSeq: 0,
    statusNote: '',
    statusNoteTimer: null
  };

  var player = {
    open: false,
    ep: null,
    sourceIndex: 0,
    hls: null,
    shaka: null,
    attempt: 0,
    failedAttempt: 0,
    failed: false,
    started: false,
    acceptVideoErrors: false,
    pendingResume: 0,
    watchdog: null,
    hideTimer: null,
    msgTimer: null,
    lastError: ''
  };

  var attemptSeq = 0;
  var lastBackKeyAt = 0;

  // ------------------------------------------------------------- utilities

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function parseDateUTC(dateStr) {
    var p = String(dateStr || '').split('-');
    if (p.length !== 3) return null;
    var d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])));
    return isNaN(d.getTime()) ? null : d;
  }

  function addDays(dateStr, days) {
    var d = parseDateUTC(dateStr);
    if (!d) return '';
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  var WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function shortDate(dateStr) {
    var d = parseDateUTC(dateStr);
    if (!d) return '';
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
  }

  function dateLong(dateStr) {
    var d = parseDateUTC(dateStr);
    if (!d) return '';
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  }

  function dateLongUpper(dateStr) {
    return dateLong(dateStr).toUpperCase();
  }

  function dateLabel(dateStr) {
    var data = state.data;
    if (!dateStr) return 'Latest';
    if (data) {
      if (dateStr === data.today) return 'Today';
      if (data.today && dateStr === addDays(data.today, -1)) return 'Yesterday';
    }
    return shortDate(dateStr);
  }

  function dateKicker(dateStr) {
    var d = parseDateUTC(dateStr);
    var wd = d ? WEEKDAYS_LONG[d.getUTCDay()] : '';
    var label = dateLabel(dateStr);
    return (label + ' · ' + dateLong(dateStr)).toUpperCase() + (d ? ' · ' + wd.toUpperCase() : '');
  }

  function defaultDateFor(data) {
    if (data.defaultDate && data.dates.indexOf(data.defaultDate) !== -1) return data.defaultDate;
    if (data.today && data.dates.indexOf(data.today) !== -1) return data.today;
    if (data.dates[0]) return data.dates[0];
    return data.defaultDate || data.today || '';
  }

  function relativeUpdated(iso) {
    if (!iso) return '';
    var t = Date.parse(iso);
    if (isNaN(t)) return '';
    var mins = Math.floor(Math.max(0, Date.now() - t) / 60000);
    if (mins < 1) return 'Updated just now';
    if (mins < 60) return 'Updated ' + mins + ' min ago';
    var hrs = Math.floor(mins / 60);
    if (hrs < 24) return 'Updated ' + hrs + ' hr ago';
    return 'Updated ' + Math.floor(hrs / 24) + ' d ago';
  }

  function formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    seconds = Math.floor(seconds);
    var h = Math.floor(seconds / 3600);
    var m = Math.floor((seconds % 3600) / 60);
    var s = seconds % 60;
    var ss = s < 10 ? '0' + s : String(s);
    if (h > 0) {
      var mm = m < 10 ? '0' + m : String(m);
      return h + ':' + mm + ':' + ss;
    }
    return m + ':' + ss;
  }

  function channelColor(key) {
    return CHANNEL_COLORS[key] || '#ffb020';
  }

  function channelIndex(key) {
    if (!state.data) return 0;
    for (var i = 0; i < state.data.channels.length; i++) {
      if (state.data.channels[i].key === key) return i;
    }
    return 0;
  }

  function currentChannel() {
    if (!state.data) return null;
    for (var i = 0; i < state.data.channels.length; i++) {
      if (state.data.channels[i].key === state.activeChannel) return state.data.channels[i];
    }
    return state.data.channels[0] || null;
  }

  function currentEpisodes() {
    if (!state.data || !state.data.days) return [];
    var day = state.data.days[state.activeDate];
    if (!day) return [];
    return day[state.activeChannel] || [];
  }

  function isValidGuide(d) {
    return !!(d && typeof d === 'object' && Array.isArray(d.dates) && Array.isArray(d.channels) &&
      d.channels.length && d.days && typeof d.days === 'object');
  }

  function initials(name) {
    var words = String(name || 'TV').trim().split(/\s+/).slice(0, 2);
    var out = '';
    for (var i = 0; i < words.length; i++) {
      if (words[i]) out += words[i].charAt(0).toUpperCase();
    }
    return out || 'TV';
  }

  function firstPlayableChannel(data, dateStr) {
    var day = data.days ? data.days[dateStr] : null;
    if (day) {
      for (var i = 0; i < data.channels.length; i++) {
        var key = data.channels[i].key;
        if (day[key] && day[key].length) return key;
      }
    }
    return data.channels[0] ? data.channels[0].key : 'sun';
  }

  // ------------------------------------------------------------ guide render

  function iconSVG(name) {
    if (name === 'wifi') {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<path d="M2 8.8a15.5 15.5 0 0 1 20 0"/><path d="M5.5 12.5a10.5 10.5 0 0 1 13 0"/><path d="M9 16.2a5.5 5.5 0 0 1 6 0"/>' +
        '<circle cx="12" cy="19.5" r="1.1" fill="currentColor" stroke="none"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="2.5" y="5" width="19" height="12.5" rx="2.6"/><path d="M8.5 21h7"/><path d="M12 17.5V21"/><path d="M10 9.2l4.6 2.3-4.6 2.3z" fill="currentColor" stroke="none"/></svg>';
  }

  function skeletonHTML() {
    var cards = '';
    for (var i = 0; i < 8; i++) {
      cards += '<div class="sk-card"><div class="sk-poster"></div><div class="sk-line w70"></div><div class="sk-line w40"></div></div>';
    }
    return '<div class="sk-head"><span class="sk-spinner"></span><span>' + esc(state.loadingText) + '</span></div>' +
      '<div class="sk-grid">' + cards + '</div>';
  }

  function stateBoxHTML(kind) {
    var isError = kind === 'error';
    var ch = currentChannel();
    var kicker = isError ? 'Connection hiccup' : ((ch ? ch.name : 'Guide') + ' · ' + dateLabel(state.activeDate));
    var title = isError ? 'Couldn\'t load the guide' : 'No episodes here yet';
    var text;
    if (isError) {
      text = (state.errorMessage || 'The guide service did not answer.') + ' Check the connection, then try again.';
    } else {
      text = (ch ? ch.name : 'This channel') + ' hasn\'t posted episodes for ' + dateLabel(state.activeDate).toLowerCase() +
        ' (' + dateLong(state.activeDate) + '). Try another date or channel.';
    }
    var button = isError ? 'Try again' : 'Refresh guide';
    return '<div class="state-box ' + kind + '">' +
      '<div class="state-icon">' + iconSVG(isError ? 'wifi' : 'tv') + '</div>' +
      '<div class="state-kicker">' + esc(kicker) + '</div>' +
      '<h3 class="state-title">' + esc(title) + '</h3>' +
      '<p class="state-text">' + esc(text) + '</p>' +
      '<div class="state-btn" id="stateBtn" role="button">' + button + '</div>' +
      '</div>';
  }

  function cardHTML(ep, index) {
    var poster = '';
    if (ep.poster) {
      poster = '<img src="' + esc(ep.poster) + '" alt="" onerror="this.style.display=\'none\'">';
    }
    var topSource = ep.sources && ep.sources[0];
    var quality = topSource && topSource.quality ? '<span class="badge quality">' + esc(topSource.quality) + '</span>' : '';
    var sub = [ep.kind || 'Episode', shortDate(ep.date)].filter(Boolean).join(' · ');
    return '<div class="card" data-index="' + index + '" role="button">' +
      '<div class="card-poster">' +
      '<span class="fallback">' + esc(initials(ep.show)) + '</span>' + poster +
      '<span class="badge">' + esc(ep.kind || 'Episode') + '</span>' + quality +
      '<span class="play-orb" aria-hidden="true"></span>' +
      '</div>' +
      '<div class="card-info">' +
      '<span class="card-title">' + esc(ep.show || ep.title || 'Untitled') + '</span>' +
      '<span class="card-sub">' + esc(sub) + '</span>' +
      '</div>' +
      '</div>';
  }

  function renderMasthead() {
    if (state.data && state.data.today) {
      var d = parseDateUTC(state.data.today);
      el.guideChipText.textContent = (d ? WEEKDAYS[d.getUTCDay()] + ' · ' : '') + dateLongUpper(state.data.today) + ' · TV GUIDE';
    } else if (state.view === 'error') {
      el.guideChipText.textContent = 'GUIDE OFFLINE';
    } else {
      el.guideChipText.textContent = 'CONNECTING TO GUIDE…';
    }
  }

  function renderNav() {
    if (!state.data) {
      el.channelTabs.innerHTML = '';
      el.dayPills.innerHTML = '';
      return;
    }
    var chHtml = '';
    state.data.channels.forEach(function (ch, i) {
      var classes = 'tab' + (ch.key === state.activeChannel ? ' active' : '') +
        (state.focusZone === 'top' && state.topIndex === i ? ' focused' : '');
      chHtml += '<div class="' + classes + '" data-index="' + i + '" role="tab" aria-selected="' + (ch.key === state.activeChannel ? 'true' : 'false') + '" style="--ch:' + channelColor(ch.key) + '">' +
        '<span class="dot"></span><span class="num">0' + (i + 1) + '</span><span class="label">' + esc(ch.name) + '</span></div>';
    });
    var offset = state.data.channels.length;
    var pillHtml = '';
    state.data.dates.forEach(function (d, j) {
      var idx = offset + j;
      var classes = 'day-pill' + (d === state.activeDate ? ' active' : '') +
        (state.focusZone === 'top' && state.topIndex === idx ? ' focused' : '');
      pillHtml += '<div class="' + classes + '" data-index="' + idx + '" role="button">' + esc(dateLabel(d)) + '</div>';
    });
    el.channelTabs.innerHTML = chHtml;
    el.dayPills.innerHTML = pillHtml;

    Array.prototype.forEach.call(el.channelTabs.children, function (node) {
      node.addEventListener('click', function () {
        selectTopIndex(parseInt(node.getAttribute('data-index'), 10));
      });
    });
    Array.prototype.forEach.call(el.dayPills.children, function (node) {
      node.addEventListener('click', function () {
        selectTopIndex(parseInt(node.getAttribute('data-index'), 10));
      });
    });
  }

  function bindStateButton() {
    var btn = document.getElementById('stateBtn');
    if (btn) {
      btn.addEventListener('click', function () {
        state.focusZone = 'retry';
        onStateAction();
      });
    }
  }

  function updateStateButtonFocus() {
    var btn = document.getElementById('stateBtn');
    if (btn) btn.classList.toggle('focused', state.focusZone === 'retry');
  }

  function renderStage() {
    if (state.view === 'loading') {
      el.gridViewport.style.display = 'none';
      el.stateLayer.hidden = false;
      el.stateLayer.className = 'state-layer loading';
      el.stateLayer.innerHTML = skeletonHTML();
      el.stageKicker.textContent = 'TUNING IN';
      el.stageTitle.textContent = 'Dhool';
      el.stageMeta.innerHTML = '';
      return;
    }
    if (state.view === 'error') {
      el.gridViewport.style.display = 'none';
      el.stateLayer.hidden = false;
      el.stateLayer.className = 'state-layer error';
      el.stateLayer.innerHTML = stateBoxHTML('error');
      bindStateButton();
      el.stageKicker.textContent = 'GUIDE OFFLINE';
      el.stageTitle.textContent = 'Dhool';
      el.stageMeta.innerHTML = '';
      updateStateButtonFocus();
      return;
    }

    var ch = currentChannel();
    var eps = currentEpisodes();
    el.stageKicker.textContent = dateKicker(state.activeDate);
    el.stageTitle.textContent = ch ? ch.name : 'Dhool';
    var meta = '<span class="meta-pill"><b>' + eps.length + '</b> ' + (eps.length === 1 ? 'episode' : 'episodes') + '</span>';
    var updated = relativeUpdated(state.data.updatedAt);
    if (updated) meta += '<span class="meta-pill">' + esc(updated) + '</span>';
    el.stageMeta.innerHTML = meta;

    if (eps.length) {
      el.stateLayer.hidden = true;
      el.stateLayer.className = 'state-layer';
      el.stateLayer.innerHTML = '';
      el.gridViewport.style.display = 'block';
      el.epGrid.innerHTML = eps.map(cardHTML).join('');
      el.epGrid.style.transition = 'none';
      if (state.focusZone === 'grid') {
        updateGridFocus();
      } else {
        state.scrollRow = 0;
        el.epGrid.style.transform = 'translateY(0px)';
      }
      // Force layout before re-enabling the scroll transition.
      void el.epGrid.offsetHeight;
      el.epGrid.style.transition = '';
    } else {
      if (state.focusZone === 'grid') state.focusZone = 'retry';
      el.gridViewport.style.display = 'none';
      el.epGrid.innerHTML = '';
      el.epGrid.style.transform = 'translateY(0px)';
      state.scrollRow = 0;
      el.stateLayer.hidden = false;
      el.stateLayer.className = 'state-layer empty';
      el.stateLayer.innerHTML = stateBoxHTML('empty');
      bindStateButton();
      updateStateButtonFocus();
    }
  }

  function renderFooter() {
    var html = '';
    if (state.data && state.view === 'grid') {
      var parts = [];
      if (state.statusNote) parts.push('<span class="status-note">' + esc(state.statusNote) + '</span>');
      var eps = currentEpisodes();
      var ch = currentChannel();
      parts.push(esc(eps.length + (eps.length === 1 ? ' episode' : ' episodes')));
      if (ch) parts.push(esc(ch.name));
      if (state.activeDate) parts.push(esc(dateLabel(state.activeDate)));
      html = parts.join('<span class="sep">·</span>');
    } else if (state.view === 'loading') {
      html = 'Connecting to the guide…';
    }
    el.footerStatus.innerHTML = html;
  }

  function renderAll() {
    renderMasthead();
    renderNav();
    renderStage();
    renderFooter();
  }

  function setStatusNote(text, holdMs) {
    clearTimeout(state.statusNoteTimer);
    state.statusNote = text || '';
    renderFooter();
    if (text && holdMs) {
      state.statusNoteTimer = setTimeout(function () {
        state.statusNote = '';
        renderFooter();
      }, holdMs);
    }
  }

  function updateGridFocus() {
    var cards = el.epGrid.children;
    for (var i = 0; i < cards.length; i++) {
      cards[i].classList.toggle('focused', state.focusZone === 'grid' && i === state.gridIndex);
    }
    if (state.focusZone === 'grid' && cards.length) {
      positionGrid();
    }
  }

  function positionGrid() {
    var cards = el.epGrid.children;
    if (!cards.length) return;
    var vpStyle = window.getComputedStyle(el.gridViewport);
    var rowGap = 22;
    var padTop = parseFloat(vpStyle.paddingTop) || 0;
    var rowHeight = cards[0].offsetHeight || 300;
    if (cards.length > COLS) {
      var delta = cards[COLS].offsetTop - cards[0].offsetTop;
      if (delta > rowHeight) rowGap = delta - rowHeight;
    }
    var viewportH = el.gridViewport.clientHeight - padTop;
    var step = rowHeight + rowGap;
    if (step <= 0) return;
    var visibleRows = Math.max(1, Math.floor((viewportH + rowGap) / step));
    var totalRows = Math.ceil(cards.length / COLS);
    var maxRow = Math.max(0, totalRows - visibleRows);
    var row = Math.floor(state.gridIndex / COLS);
    if (row < state.scrollRow) state.scrollRow = row;
    else if (row >= state.scrollRow + visibleRows) state.scrollRow = row - visibleRows + 1;
    if (state.scrollRow > maxRow) state.scrollRow = maxRow;
    if (state.scrollRow < 0) state.scrollRow = 0;
    el.epGrid.style.transform = 'translateY(' + (-(state.scrollRow * step)) + 'px)';
  }

  // ------------------------------------------------------------- guide keys

  function setFocusZone(zone) {
    if (!state.data) return;
    if (zone === 'top') {
      state.topIndex = Math.max(0, channelIndex(state.activeChannel));
    }
    if (zone !== 'grid') state.scrollRow = 0;
    state.focusZone = zone;
    renderNav();
    updateGridFocus();
    updateStateButtonFocus();
  }

  function selectTopIndex(index) {
    if (!state.data) return;
    var chCount = state.data.channels.length;
    var total = chCount + state.data.dates.length;
    if (!total) return;
    index = ((index % total) + total) % total;
    state.topIndex = index;
    state.focusZone = 'top';
    state.scrollRow = 0;

    var changed = false;
    if (index < chCount) {
      var key = state.data.channels[index].key;
      if (key !== state.activeChannel) {
        state.activeChannel = key;
        changed = true;
      }
    } else {
      var date = state.data.dates[index - chCount];
      if (date && date !== state.activeDate) {
        state.activeDate = date;
        changed = true;
      }
    }

    if (changed) {
      state.gridIndex = 0;
      state.scrollRow = 0;
      renderNav();
      renderStage();
      renderFooter();
      updateStateButtonFocus();
    } else {
      renderNav();
      updateGridFocus();
      updateStateButtonFocus();
      renderFooter();
    }
  }

  function handleGuideKey(k) {
    if (!state.data || state.view !== 'grid') {
      if (state.view === 'error' && k === KEYS.OK && state.focusZone === 'retry') onStateAction();
      return;
    }
    if (state.focusZone === 'top') {
      if (k === KEYS.LEFT) selectTopIndex(state.topIndex - 1);
      else if (k === KEYS.RIGHT) selectTopIndex(state.topIndex + 1);
      else if (k === KEYS.DOWN || k === KEYS.OK) {
        if (currentEpisodes().length) setFocusZone('grid');
        else setFocusZone('retry');
      }
      return;
    }
    if (state.focusZone === 'retry') {
      if (k === KEYS.UP) setFocusZone('top');
      else if (k === KEYS.OK) onStateAction();
      return;
    }

    var eps = currentEpisodes();
    if (!eps.length) {
      setFocusZone('top');
      return;
    }
    if (k === KEYS.UP) {
      if (state.gridIndex < COLS) {
        setFocusZone('top');
        return;
      }
      state.gridIndex -= COLS;
    } else if (k === KEYS.DOWN) {
      if (state.gridIndex + COLS >= eps.length) return;
      state.gridIndex += COLS;
    } else if (k === KEYS.LEFT) {
      if (state.gridIndex % COLS === 0) return;
      state.gridIndex -= 1;
    } else if (k === KEYS.RIGHT) {
      if (state.gridIndex % COLS === COLS - 1 || state.gridIndex + 1 >= eps.length) return;
      state.gridIndex += 1;
    } else if (k === KEYS.OK) {
      var ep = eps[state.gridIndex];
      if (ep) openPlayer(ep);
      return;
    } else {
      return;
    }
    updateGridFocus();
  }

  function onStateAction() {
    if (state.view === 'error') {
      retryLoad();
      return;
    }
    if (state.view === 'grid') {
      if (state.fetching) {
        setStatusNote('Refreshing guide…');
        return;
      }
      setStatusNote('Refreshing guide…');
      fetchGuide();
    }
  }

  function retryLoad() {
    if (state.fetching) return;
    state.view = 'loading';
    state.errorMessage = '';
    state.data = null;
    state.focusZone = 'retry';
    renderAll();
    fetchGuide();
  }

  function closeApp() {
    try {
      if (window.PalmSystem && typeof window.PalmSystem.platformBack === 'function') {
        window.PalmSystem.platformBack();
        return;
      }
    } catch (e) {}
    try { window.history.back(); } catch (e) {}
  }

  // ------------------------------------------------------------ data loading

  function xhrGet(url, timeoutMs, cb) {
    var xhr = new XMLHttpRequest();
    var done = false;
    function finish(err, data) {
      if (done) return;
      done = true;
      cb(err, data);
    }
    xhr.open('GET', url, true);
    xhr.timeout = timeoutMs;
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { finish(null, JSON.parse(xhr.responseText)); }
        catch (e) { finish(new Error('The guide sent unexpected data.')); }
      } else {
        var message = 'The guide service answered with an error (' + xhr.status + ').';
        try {
          var body = JSON.parse(xhr.responseText);
          if (body && body.message) message = body.message;
        } catch (e) {}
        finish(new Error(message));
      }
    };
    xhr.onerror = function () { finish(new Error('Network unavailable.')); };
    xhr.ontimeout = function () { finish(new Error('The guide took too long to answer.')); };
    xhr.onabort = function () { finish(new Error('The guide request was cancelled.')); };
    try { xhr.send(); } catch (e) { finish(e); }
  }

  function fetchGuide() {
    if (state.fetching) return;
    state.fetching = true;
    var reqId = ++state.reqSeq;
    if (state.view === 'grid' && state.data && !state.statusNote) {
      setStatusNote('Refreshing guide…');
    }
    xhrGet(API_BASE + '/api/home?ts=' + Date.now(), 55000, function (err, data) {
      if (reqId !== state.reqSeq) return;
      state.fetching = false;
      if (err || !isValidGuide(data)) {
        handleGuideError(err || new Error('The guide sent unexpected data.'));
        return;
      }
      handleGuideData(data);
    });
  }

  function handleGuideError(err) {
    state.errorMessage = (err && err.message) ? err.message : 'The guide service did not answer.';
    if (state.data) {
      state.view = 'grid';
      setStatusNote('Saved guide · refresh failed', 6000);
    } else {
      state.view = 'error';
      state.focusZone = 'retry';
      renderAll();
    }
  }

  function handleGuideData(data) {
    var hadData = !!state.data;
    var prevChannel = state.activeChannel;
    var prevDate = state.activeDate;

    state.data = data;
    state.errorMessage = '';
    clearTimeout(state.statusNoteTimer);
    state.statusNote = '';
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(data)); } catch (e) {}

    if (!hadData) {
      state.activeDate = defaultDateFor(data);
      state.activeChannel = firstPlayableChannel(data, state.activeDate);
      state.focusZone = 'grid';
      state.gridIndex = 0;
      state.scrollRow = 0;
    } else {
      var keys = data.channels.map(function (c) { return c.key; });
      if (keys.indexOf(state.activeChannel) === -1) state.activeChannel = keys[0];
      if (!state.activeDate || data.dates.indexOf(state.activeDate) === -1 || !data.days[state.activeDate]) {
        state.activeDate = defaultDateFor(data);
      }
    }

    state.view = 'grid';
    var eps = currentEpisodes();

    if (state.focusZone === 'grid') {
      if (!eps.length) {
        if (hadData) {
          state.focusZone = 'top';
        } else {
          state.focusZone = 'retry';
        }
      } else if (prevChannel !== state.activeChannel || prevDate !== state.activeDate) {
        state.gridIndex = 0;
        state.scrollRow = 0;
      } else if (state.gridIndex >= eps.length) {
        state.gridIndex = Math.max(0, eps.length - 1);
      }
    } else if (state.focusZone === 'retry') {
      if (eps.length) {
        state.focusZone = 'grid';
        state.gridIndex = 0;
        state.scrollRow = 0;
      }
    } else {
      state.topIndex = Math.max(0, channelIndex(state.activeChannel));
    }

    renderAll();
    updateStateButtonFocus();
  }

  function restoreCached(data) {
    state.data = data;
    state.view = 'grid';
    state.activeDate = defaultDateFor(data);
    state.activeChannel = firstPlayableChannel(data, state.activeDate);
    state.focusZone = 'grid';
    state.gridIndex = 0;
    state.scrollRow = 0;
    state.topIndex = Math.max(0, channelIndex(state.activeChannel));
    if (!currentEpisodes().length) state.focusZone = 'retry';
    renderAll();
    updateStateButtonFocus();
  }

  function maybeBackgroundRefresh() {
    if (state.fetching || !state.data || state.view !== 'grid') return;
    var updated = Date.parse(state.data.updatedAt);
    if (isNaN(updated) || Date.now() - updated > 4 * 60 * 1000) {
      setStatusNote('Refreshing guide…');
      fetchGuide();
    }
  }

  // ------------------------------------------------------------------ player

  function setPlayerMsg(text, durationMs) {
    clearTimeout(player.msgTimer);
    if (!text) {
      el.playerMsg.classList.remove('show');
      el.playerMsg.textContent = '';
      return;
    }
    el.playerMsg.textContent = text;
    el.playerMsg.classList.add('show');
    player.msgTimer = setTimeout(function () {
      el.playerMsg.classList.remove('show');
    }, durationMs || 2800);
  }

  function setBusy(mode, title, sub) {
    if (mode === 'hidden') {
      el.playerCenter.hidden = true;
      el.playerCenter.className = 'player-center';
      return;
    }
    el.playerCenter.hidden = false;
    el.playerCenter.className = 'player-center ' + mode;
    el.playerSpinner.style.display = (mode === 'loading' || mode === 'buffering') ? 'block' : 'none';
    el.playerCenterTitle.textContent = title || '';
    el.playerCenterSub.textContent = sub || '';
  }

  function showControls() {
    clearTimeout(player.hideTimer);
    el.player.classList.remove('ui-hidden');
  }

  function keepControls() {
    clearTimeout(player.hideTimer);
    el.player.classList.remove('ui-hidden');
  }

  function scheduleHide() {
    clearTimeout(player.hideTimer);
    if (!player.open) return;
    if (!player.started || el.video.paused || player.failed) return;
    player.hideTimer = setTimeout(function () {
      if (player.open && player.started && !el.video.paused && !player.failed) {
        el.player.classList.add('ui-hidden');
      }
    }, 4500);
  }

  function updatePlayerProgress() {
    var v = el.video;
    var dur = v.duration;
    var cur = v.currentTime || 0;
    var hasDur = isFinite(dur) && dur > 0;
    el.curTime.textContent = formatTime(cur);
    el.durTime.textContent = hasDur ? formatTime(dur) : '0:00';
    el.progressFill.style.width = hasDur ? Math.min(100, (cur / dur) * 100) + '%' : '0%';
    var bufEnd = 0;
    try {
      for (var i = 0; i < v.buffered.length; i++) {
        var s = v.buffered.start(i);
        var e = v.buffered.end(i);
        if (s <= cur + 0.5 && e >= cur) { bufEnd = e; break; }
        if (e > bufEnd) bufEnd = e;
      }
    } catch (e) {}
    el.progressBuf.style.width = hasDur ? Math.min(100, (bufEnd / dur) * 100) + '%' : '0%';
  }

  function sourceLabel(src) {
    if (!src) return 'Stream';
    if (src.label) return src.label;
    var bits = [];
    if (src.quality) bits.push(src.quality);
    if (src.provider) bits.push(src.provider);
    return bits.join(' · ') || 'Stream';
  }

  function destroyEngine() {
    clearTimeout(player.watchdog);
    player.watchdog = null;
    player.acceptVideoErrors = false;
    if (player.hls) {
      try { player.hls.destroy(); } catch (e) {}
      player.hls = null;
    }
    if (player.shaka) {
      try { player.shaka.destroy(); } catch (e) {}
      player.shaka = null;
    }
    try { el.video.pause(); } catch (e) {}
    try { el.video.removeAttribute('src'); } catch (e) {}
    try { el.video.load(); } catch (e) {}
  }

  function tryPlay(attempt, resumeAt) {
    if (!player.open || player.attempt !== attempt) return;
    if (resumeAt && resumeAt > 1) player.pendingResume = resumeAt;
    var p = el.video.play();
    if (p && p.catch) {
      p.catch(function (err) {
        if (!player.open || player.attempt !== attempt) return;
        var name = err && err.name;
        if (name === 'NotAllowedError') {
          setBusy('paused', 'Ready to play', 'Press OK to start playback');
          showControls();
          keepControls();
        } else if (name && name !== 'AbortError') {
          player.lastError = 'play rejected: ' + name;
          attemptFail(attempt, 'play rejected');
        }
      });
    }
  }

  function startHls(src, attempt, resumeAt) {
    var Hls = window.Hls;
    var hls = new Hls({
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      enableSoftwareAES: true,
      manifestLoadingTimeOut: 15000,
      manifestLoadingMaxRetry: 1,
      levelLoadingTimeOut: 15000,
      levelLoadingMaxRetry: 1,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 2
    });
    player.hls = hls;
    hls.on(Hls.Events.MANIFEST_PARSED, function () {
      if (!player.open || player.attempt !== attempt) return;
      player.acceptVideoErrors = true;
      tryPlay(attempt, resumeAt);
    });
    hls.on(Hls.Events.ERROR, function (evt, data) {
      if (!player.open || player.attempt !== attempt) return;
      if (data && data.fatal) {
        player.lastError = 'hls ' + data.type + ': ' + data.details;
        attemptFail(attempt, 'hls fatal');
      }
    });
    hls.attachMedia(el.video);
    hls.loadSource(src.url);
  }

  function startShaka(src, attempt, resumeAt) {
    if (!window.shaka || !window.shaka.Player) {
      attemptFail(attempt, 'shaka unavailable');
      return;
    }
    try { window.shaka.polyfill.installAll(); } catch (e) {}
    var sp;
    try {
      sp = new window.shaka.Player(el.video);
      player.shaka = sp;
    } catch (e) {
      attemptFail(attempt, 'shaka init failed');
      return;
    }
    var drm = src.drm || {};
    if (drm.widevine || drm.playready) {
      var servers = {};
      if (drm.widevine) servers['com.widevine.alpha'] = drm.widevine;
      if (drm.playready) servers['com.microsoft.playready'] = drm.playready;
      try { sp.configure({ drm: { servers: servers } }); } catch (e) {}
    }
    sp.addEventListener('error', function (e) {
      if (!player.open || player.attempt !== attempt) return;
      var code = e && e.detail && e.detail.code;
      player.lastError = 'shaka error ' + code;
      attemptFail(attempt, 'shaka error');
    });
    var loaded;
    try {
      loaded = sp.load(src.url);
    } catch (e) {
      attemptFail(attempt, 'shaka load threw');
      return;
    }
    if (loaded && loaded.then) {
      loaded.then(function () {
        if (!player.open || player.attempt !== attempt) return;
        player.acceptVideoErrors = true;
        tryPlay(attempt, resumeAt);
      }).catch(function () {
        attemptFail(attempt, 'shaka load failed');
      });
    }
  }

  function startSource(index, resumeAt, note) {
    var ep = player.ep;
    if (!ep) return;
    var src = ep.sources[index];
    if (!src) {
      playerFailed();
      return;
    }
    var attempt = ++attemptSeq;
    player.attempt = attempt;
    player.failedAttempt = 0;
    player.failed = false;
    player.started = false;
    player.acceptVideoErrors = false;
    player.pendingResume = 0;
    player.sourceIndex = index;
    player.lastError = '';
    destroyEngine();

    el.playerSourceText.textContent = sourceLabel(src);
    if (note) setPlayerMsg(note, 3200); else setPlayerMsg('');
    setBusy('loading', 'Starting ' + (src.quality || '') + ' stream…', index > 0 ? 'Trying the backup source' : 'Loading from ' + (src.provider || 'source'));
    updatePlayerProgress();
    showControls();
    keepControls();

    player.watchdog = setTimeout(function () {
      if (player.open && player.attempt === attempt && !player.started) {
        player.lastError = 'start timed out';
        attemptFail(attempt, 'start timeout');
      }
    }, 16000);

    if (src.format === 'dash' || src.drm) {
      startShaka(src, attempt, resumeAt);
    } else if (src.format === 'mp4') {
      player.acceptVideoErrors = true;
      el.video.src = src.url;
      el.video.load();
      tryPlay(attempt, resumeAt);
    } else if (window.Hls && window.Hls.isSupported()) {
      startHls(src, attempt, resumeAt);
    } else if (el.video.canPlayType('application/vnd.apple.mpegurl')) {
      player.acceptVideoErrors = true;
      el.video.src = src.url;
      el.video.load();
      tryPlay(attempt, resumeAt);
    } else {
      attemptFail(attempt, 'hls unsupported');
    }
  }

  function playerFailed() {
    player.failed = true;
    clearTimeout(player.watchdog);
    player.watchdog = null;
    clearTimeout(player.hideTimer);
    setBusy('error', 'Couldn\'t play this episode', 'The stream did not respond. Press OK to retry, or Back to return to the guide.');
    showControls();
    keepControls();
  }

  function attemptFail(attempt, reason) {
    if (!player.open || player.attempt !== attempt) return;
    if (player.failedAttempt === attempt) return;
    player.failedAttempt = attempt;
    if (reason) player.lastError = reason;
    clearTimeout(player.watchdog);
    player.watchdog = null;
    var ep = player.ep;
    var resume = (player.started && isFinite(el.video.currentTime)) ? el.video.currentTime : 0;
    if (ep && player.sourceIndex + 1 < ep.sources.length) {
      var next = ep.sources[player.sourceIndex + 1];
      startSource(player.sourceIndex + 1, resume, 'Stream hiccup — switching to ' + sourceLabel(next));
    } else {
      playerFailed();
    }
  }

  function openPlayer(ep) {
    if (!ep || !ep.sources || !ep.sources.length) return;
    clearTimeout(state.statusNoteTimer);
    player.open = true;
    player.ep = ep;
    player.sourceIndex = 0;
    player.failed = false;
    player.started = false;
    el.playerTitle.textContent = ep.show || ep.title || 'Now Playing';
    el.curTime.textContent = '0:00';
    el.durTime.textContent = '0:00';
    el.progressFill.style.width = '0%';
    el.progressBuf.style.width = '0%';
    setPlayerMsg('');
    el.player.hidden = false;
    el.player.classList.remove('ui-hidden');
    startSource(0, 0, '');
  }

  function exitPlayer() {
    if (!player.open) return;
    player.open = false;
    player.failed = false;
    player.started = false;
    player.attempt = ++attemptSeq;
    clearTimeout(player.hideTimer);
    clearTimeout(player.msgTimer);
    clearTimeout(player.watchdog);
    destroyEngine();
    setBusy('hidden');
    setPlayerMsg('');
    el.player.hidden = true;
    el.player.classList.remove('ui-hidden');
    player.ep = null;
    if (state.data && state.view === 'grid') {
      renderStage();
      updateStateButtonFocus();
    }
    maybeBackgroundRefresh();
  }

  function togglePause() {
    if (!player.open) return;
    if (player.failed) {
      startSource(player.sourceIndex, 0, 'Retrying…');
      return;
    }
    if (el.video.paused) {
      var p = el.video.play();
      if (p && p.catch) {
        p.catch(function (err) {
          if (err && err.name === 'NotAllowedError') {
            setBusy('paused', 'Ready to play', 'Press OK to start playback');
            showControls();
            keepControls();
          }
        });
      }
      showControls();
      scheduleHide();
    } else {
      el.video.pause();
      showControls();
      keepControls();
    }
  }

  function seekBy(delta) {
    if (!player.open || player.failed) return;
    var v = el.video;
    if (!player.started || v.readyState < 1) {
      setPlayerMsg('Wait for the video to start', 1600);
      return;
    }
    var d = v.duration;
    if (!isFinite(d) || d <= 0) {
      setPlayerMsg('Seeking is not available for this stream', 2000);
      return;
    }
    var target = Math.max(0, Math.min(d - 1, (v.currentTime || 0) + delta));
    try { v.currentTime = target; } catch (e) {
      setPlayerMsg('Seeking is not available for this stream', 2000);
      return;
    }
    setPlayerMsg(delta < 0 ? 'Rewind 10 seconds' : 'Forward 10 seconds', 1400);
    updatePlayerProgress();
  }

  function handlePlayerKey(k) {
    if (k === KEYS.BACK || k === KEYS.ESC || k === KEYS.BACK_WIN || k === KEYS.STOP) {
      exitPlayer();
      return;
    }
    showControls();
    if (k === KEYS.OK) {
      if (player.failed) {
        startSource(player.sourceIndex, 0, 'Retrying…');
      } else {
        togglePause();
      }
      return;
    }
    if (k === KEYS.PLAY || k === KEYS.PAUSE) {
      if (player.failed) return;
      if ((k === KEYS.PLAY && el.video.paused) || (k === KEYS.PAUSE && !el.video.paused)) togglePause();
      else scheduleHide();
      return;
    }
    if (k === KEYS.LEFT || k === KEYS.REW) {
      seekBy(-10);
      scheduleHide();
      return;
    }
    if (k === KEYS.RIGHT || k === KEYS.FF) {
      seekBy(10);
      scheduleHide();
      return;
    }
    if (k === KEYS.UP || k === KEYS.DOWN) scheduleHide();
  }

  function onVideoEvent(evt) {
    if (!player.open) return;
    if (evt === 'playing') {
      player.started = true;
      player.acceptVideoErrors = true;
      clearTimeout(player.watchdog);
      player.watchdog = null;
      setBusy('hidden');
      showControls();
      scheduleHide();
    } else if (evt === 'waiting') {
      if (!player.started || player.failed) return;
      setBusy('buffering', 'Buffering…', '');
      showControls();
      keepControls();
    } else if (evt === 'pause') {
      if (player.failed || !player.started || el.video.ended) return;
      setBusy('paused', 'Paused', 'Press OK to resume');
      showControls();
      keepControls();
    } else if (evt === 'ended') {
      exitPlayer();
    } else if (evt === 'loadedmetadata') {
      if (player.pendingResume && player.pendingResume > 1) {
        var t = player.pendingResume;
        player.pendingResume = 0;
        try { el.video.currentTime = t; } catch (e) {}
      }
      updatePlayerProgress();
    } else if (evt === 'progress') {
      updatePlayerProgress();
    } else if (evt === 'error') {
      if (player.failed || !player.acceptVideoErrors) return;
      var code = el.video.error ? el.video.error.code : 0;
      player.lastError = 'video error ' + code;
      attemptFail(player.attempt, 'video error');
    }
  }

  // --------------------------------------------------------------- wiring

  ['playing', 'waiting', 'pause', 'ended', 'loadedmetadata', 'progress'].forEach(function (evt) {
    el.video.addEventListener(evt, function () { onVideoEvent(evt); });
  });
  el.video.addEventListener('error', function () { onVideoEvent('error'); });
  el.video.addEventListener('timeupdate', function () { if (player.open) updatePlayerProgress(); });
  el.video.addEventListener('durationchange', function () { if (player.open) updatePlayerProgress(); });
  el.video.addEventListener('seeked', function () { if (player.open) updatePlayerProgress(); });

  document.addEventListener('keydown', function (e) {
    var k = e.keyCode || e.which;
    if (player.open) {
      if ([13, 37, 38, 39, 40, 461, 27, 10009, 415, 19, 412, 413, 417].indexOf(k) === -1) return;
      e.preventDefault();
      e.stopPropagation();
      handlePlayerKey(k);
      return;
    }
    if ([37, 38, 39, 40, 13, 461, 27, 10009].indexOf(k) === -1) return;
    e.preventDefault();
    e.stopPropagation();
    if (k === KEYS.BACK || k === KEYS.ESC || k === KEYS.BACK_WIN) {
      lastBackKeyAt = Date.now();
      closeApp();
      return;
    }
    handleGuideKey(k);
  }, true);

  window.addEventListener('popstate', function () {
    try { window.history.pushState({ dhool: true }, ''); } catch (e) {}
    if (Date.now() - lastBackKeyAt < 500) return;
    if (player.open) exitPlayer();
    else closeApp();
  });

  try {
    window.history.replaceState({ dhool: true }, '');
    window.history.pushState({ dhool: true }, '');
  } catch (e) {}

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      if (player.open && !el.video.paused) {
        try { el.video.pause(); } catch (e) {}
      }
    } else if (!player.open && state.view === 'grid') {
      maybeBackgroundRefresh();
    }
  });

  function init() {
    var cached = null;
    try { cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { cached = null; }
    if (isValidGuide(cached)) {
      restoreCached(cached);
      fetchGuide();
    } else {
      state.view = 'loading';
      renderAll();
      fetchGuide();
    }
  }

  window.__dhool = {
    state: state,
    player: player,
    api: API_BASE,
    refresh: function () { onStateAction(); }
  };

  init();
})();
