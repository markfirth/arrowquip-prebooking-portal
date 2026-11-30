/* Arrowquip Travel Portal — Phase 1 Excel-style itinerary + call sheet
   Reuses index.html data (ASSIGN/DAY/TIME/DUR/APPT/APPTMETA/LOGI/XVISITS) and
   tlCompute / createVisit / setApptStatus / roadRoute. Does not invent a parallel store. */
(function (global) {
  'use strict';

  var TAB = 'itinerary'; /* itinerary | callsheet | prospecting | bookings | notes */
  var DAY_OPEN = {}; /* wk|day -> bool */
  var HIGHLIGHT = null;

  var APPT_STATUSES = [
    { id: 'not_contacted', label: 'Not contacted', tone: 'grey' },
    { id: 'attempting', label: 'Attempting contact', tone: 'blue' },
    { id: 'awaiting', label: 'Awaiting confirmation', tone: 'amber' },
    { id: 'callback', label: 'Call back required', tone: 'amber' },
    { id: 'confirmed', label: 'Confirmed', tone: 'green' },
    { id: 'completed', label: 'Completed', tone: 'green' },
    { id: 'cancelled', label: 'Cancelled', tone: 'red' },
  ];

  var ADD_TYPES = [
    { id: 'dealer', label: 'Existing dealer visit' },
    { id: 'prospect', label: 'Prospect visit' },
    { id: 'event', label: 'Event' },
    { id: 'meeting', label: 'Internal meeting' },
    { id: 'flight_in', label: 'Flight (arrival)' },
    { id: 'flight_out', label: 'Flight (departure)' },
    { id: 'hotel', label: 'Hotel' },
    { id: 'rental_pickup', label: 'Rental car pickup' },
    { id: 'rental_return', label: 'Rental car return' },
    { id: 'personal', label: 'Personal activity' },
    { id: 'other', label: 'Other' },
  ];

  function esc(s) {
    return global.esc
      ? global.esc(s)
      : String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
          return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
  }
  function t12(hhmm) {
    try { return global.t12s ? global.t12s(hhmm) : hhmm; } catch (e) { return hhmm || ''; }
  }
  function endTime(start, dur) {
    if (!start || !dur) return '';
    try { return global.addMin(start, dur); } catch (e) { return ''; }
  }
  function fmtDur(m) {
    try { return global.fmtDur ? global.fmtDur(m) : (m + 'm'); } catch (e) { return m + 'm'; }
  }

  function normalizeStatus(raw, confirmed) {
    var s = String(raw || '').toLowerCase();
    if (s === 'planned' || s === 'not_contacted' || !s) return confirmed ? 'confirmed' : 'not_contacted';
    if (s === 'attempting_contact') return 'attempting';
    if (s === 'awaiting_confirmation') return 'awaiting';
    if (s === 'call_back' || s === 'call_back_required') return 'callback';
    if (['not_contacted', 'attempting', 'awaiting', 'callback', 'confirmed', 'completed', 'cancelled'].indexOf(s) >= 0) return s;
    if (s === 'confirmed') return 'confirmed';
    if (s === 'completed') return 'completed';
    return confirmed ? 'confirmed' : 'not_contacted';
  }

  function statusMeta(id) {
    for (var i = 0; i < APPT_STATUSES.length; i++) if (APPT_STATUSES[i].id === id) return APPT_STATUSES[i];
    return APPT_STATUSES[0];
  }

  function contactNote(ref) {
    try {
      var m = (global.APPTMETA && global.APPTMETA[ref]) || {};
      return m.note || m.callNote || '';
    } catch (e) { return ''; }
  }

  function setContactNote(ref, note) {
    global.APPTMETA = global.APPTMETA || {};
    var meta = global.APPTMETA[ref] = global.APPTMETA[ref] || {};
    meta.note = String(note || '').slice(0, 500);
    try { global.savePlan(); } catch (e) {}
  }

  function setRichStatus(ref, status) {
    status = normalizeStatus(status, false);
    /* Confirmed stays schedule-fixed unless the salesperson explicitly changes
       status here — this path is always an explicit user action. */
    if (typeof global.setApptStatus === 'function') {
      global.setApptStatus(ref, status);
    }
    return true;
  }

  function sfBadge(dealer) {
    if (!dealer) return '';
    var sf = null;
    try { sf = global.sfLookup ? global.sfLookup(dealer) : null; } catch (e) {}
    var id = (sf && (sf.id || sf.sfAccountId)) || dealer.sfAccountId || (/^[a-zA-Z0-9]{15,18}$/.test(dealer.id || '') ? dealer.id : '');
    if (!id && !(sf && sf._source === 'salesforce') && dealer._source !== 'salesforce') {
      return '<span class="tp-sf miss" title="Not linked to Salesforce">No SF</span>';
    }
    return '<span class="tp-sf ok" title="Salesforce account ' + esc(id) + '">SF</span>';
  }

  function dealerSearchPool() {
    var pool = [];
    try {
      if (typeof global.planningUniverse === 'function') pool = global.planningUniverse().slice();
      else if (global.DEALERS) pool = global.DEALERS.slice();
    } catch (e) {}
    try {
      if (global.SF_BY_ID) {
        Object.keys(global.SF_BY_ID).forEach(function (id) {
          var d = global.SF_BY_ID[id];
          if (d && !pool.some(function (x) { return x.id === d.id; })) pool.push(d);
        });
      }
    } catch (e) {}
    return pool;
  }

  function searchDealers(q, limit) {
    q = String(q || '').trim().toLowerCase();
    limit = limit || 12;
    var pool = dealerSearchPool();
    if (!q) return pool.slice(0, limit);
    var scored = [];
    pool.forEach(function (d) {
      if (!d) return;
      var name = String(d.name || '').toLowerCase();
      var loc = String(d.loc || d.address || '').toLowerCase();
      var terr = String(d.territory || '').toLowerCase();
      var idx = name.indexOf(q);
      if (idx < 0 && loc.indexOf(q) < 0 && terr.indexOf(q) < 0) return;
      scored.push({ d: d, s: idx === 0 ? 0 : (idx > 0 ? 1 : 2) });
    });
    scored.sort(function (a, b) { return a.s - b.s || String(a.d.name).localeCompare(String(b.d.name)); });
    return scored.slice(0, limit).map(function (x) { return x.d; });
  }

  function activityLabel(kind, it) {
    if (kind === 'v' || kind === 'x') return 'Dealer visit';
    var ty = it && (global.travelType ? global.travelType(it) : it.type);
    var map = {
      flight_in: 'Flight arrival', flight_out: 'Flight departure', flight_stop: 'Flight',
      hotel: 'Hotel', rental_pickup: 'Rental pickup', rental_return: 'Rental return',
      tradeshow: 'Event', other: 'Other', food: 'Personal', fuel: 'Other', parking: 'Other',
    };
    return map[ty] || (ty || 'Activity');
  }

  function placeName(kind, e) {
    if (kind === 'v' || kind === 'x') {
      var v = kind === 'v' ? global.dvViewInitial(e.d, e.wk) : global.dvViewX(e.x);
      return v ? v.name : 'Dealer';
    }
    var it = e.x;
    try {
      if (global.travelPlaceLabel) return global.travelPlaceLabel(it) || it.name || it.airportCode || 'Stop';
    } catch (err) {}
    return (it && (it.name || it.airportCode)) || 'Stop';
  }

  function rowStatus(kind, e) {
    if (kind === 'v') {
      var st = global.apptStatusOf('i:' + e.d.id);
      var meta = (global.APPTMETA && global.APPTMETA['i:' + e.d.id]) || {};
      return normalizeStatus(meta.richStatus || meta.status || st.status, st.confirmed);
    }
    if (kind === 'x') {
      var stx = global.apptStatusOf('x:' + e.x.id);
      var metax = (global.APPTMETA && global.APPTMETA['x:' + e.x.id]) || {};
      return normalizeStatus(metax.richStatus || metax.status || stx.status, stx.confirmed);
    }
    return '';
  }

  function statusSelect(ref, cur) {
    return '<select class="tp-status tone-' + esc(statusMeta(cur).tone) + '" data-tpstatus="' + esc(ref) + '">' +
      APPT_STATUSES.map(function (s) {
        return '<option value="' + s.id + '"' + (s.id === cur ? ' selected' : '') + '>' + esc(s.label) + '</option>';
      }).join('') +
      '</select>';
  }

  function isDayOpen(wk, day) {
    var k = wk + '|' + day;
    if (DAY_OPEN.hasOwnProperty(k)) return !!DAY_OPEN[k];
    return true;
  }

  function legCell(a, b, wk) {
    try {
      if (typeof global.legRowHTML === 'function') return global.legRowHTML(a, b, wk);
    } catch (e) {}
    return '';
  }

  function activityRowHTML(kind, e, wk, tl) {
    var ref = kind === 'v' ? ('i:' + e.d.id) : (kind === 'x' ? ('x:' + e.x.id) : ('m:' + e.x.id));
    var drag = kind === 'v' ? e.d.id : (kind === 'x' ? ('xv:' + e.x.id) : e.x.id);
    var start = '';
    var dur = 0;
    var dealer = null;
    if (kind === 'v') {
      var vv = global.dvViewInitial(e.d, wk);
      start = (tl && tl.sug != null && !vv.done) ? global.addMin('00:00', ((Math.round(tl.sug) % 1440) + 1440) % 1440) : (vv.time || '');
      if (vv.done && vv.time) start = vv.time;
      dur = vv.dur || 90;
      dealer = vv.dealer;
    } else if (kind === 'x') {
      var vx = global.dvViewX(e.x);
      if (!vx) return '';
      start = vx.time || '';
      dur = vx.dur || 60;
      dealer = vx.dealer;
    } else {
      start = e.x.time || '';
      dur = global.travelDur ? global.travelDur(e.x) : (+e.x.dur || 0);
    }
    var end = endTime(start, dur);
    var st = (kind === 'v' || kind === 'x') ? rowStatus(kind, e) : '';
    var conflict = '';
    try {
      var tkey = kind === 'v' ? ('d:' + e.d.id) : (kind === 'x' ? ('x:' + e.x.id) : ('m:' + e.x.id));
      var cinfo = global.schedConflictInfo && global.schedConflictInfo(tkey, wk);
      if ((tl && tl.afterConf) || (cinfo && cinfo.conflict)) conflict = ' conflict';
      if (tl && tl.afterConf) conflict += ' after-conf';
    } catch (err) {}
    var on = HIGHLIGHT === ref ? ' on' : '';
    var locWarn = '';
    if (dealer && typeof global.dealerLocated === 'function' && !global.dealerLocated(dealer)) {
      locWarn = '<button type="button" class="tp-locwarn" data-vlocate="' + esc(dealer.id) + '" title="Address missing or not geocoded — open Locate">Locate</button>';
    }
    var statusHtml = (kind === 'v' || kind === 'x') ? statusSelect(ref, st) : '<span class="tp-muted">—</span>';
    var actions = '<button type="button" class="tp-act" data-tpedit="' + esc(ref) + '" title="Open details">Details</button>' +
      '<button type="button" class="tp-act danger" data-vdel="' + esc(ref) + '" title="Remove">✕</button>';
    if (kind === 'l') {
      actions = '<button type="button" class="tp-act" data-tvexpand="' + esc(e.x.id) + '" title="Expand travel details">Details</button>' +
        '<button type="button" class="tp-act danger" data-ldel="' + esc(e.x.id) + '" title="Remove">✕</button>';
    }
      return '<tr class="tp-row' + conflict + on + '" data-tpref="' + esc(ref) + '" data-drag="1" data-id="' + esc(drag) + '">' +
      '<td class="tp-time"><input class="tp-inp" data-tptime="' + esc(ref) + '" value="' + esc(start ? t12(start) : '') + '" placeholder="—"' + ((st === 'confirmed' || st === 'completed') ? ' title="Confirmed — change explicitly"' : '') + '></td>' +
      '<td class="tp-time">' + esc(end ? t12(end) : '—') + '</td>' +
      '<td>' + esc(activityLabel(kind, e.x || e.d)) + '</td>' +
      '<td class="tp-place">' + esc(placeName(kind, e)) + ' ' + (dealer ? sfBadge(dealer) : '') + ' ' + locWarn + '</td>' +
      '<td><input class="tp-inp tp-dur" data-tpdur="' + esc(ref) + '" value="' + esc(dur ? fmtDur(dur) : '') + '"></td>' +
      '<td>' + statusHtml + '</td>' +
      '<td class="tp-actions">' + actions + '</td>' +
      '</tr>';
  }

  function addRowHTML(wk, day) {
    return '<tr class="tp-addrow"><td colspan="7">' +
      '<button type="button" class="tp-add" data-tpadd="' + wk + '|' + day + '">+ Add</button>' +
      '</td></tr>';
  }

  function daySectionHTML(wk, dayIdx, label, dateLbl, today, entries, TL, seqIdx, entryKey) {
    var open = isDayOpen(wk, dayIdx);
    var rows = '';
    entries.forEach(function (e) {
      var key = entryKey(e);
      var i = seqIdx[key];
      if (i != null && i > 0) {
        var leg = legCell(TL.seq[i - 1], TL.seq[i], wk);
        if (leg) rows += '<tr class="tp-leg"><td colspan="7">' + leg + '</td></tr>';
      }
      var tl = TL.by[key];
      rows += activityRowHTML(e.k, e, wk, tl);
    });
    rows += addRowHTML(wk, dayIdx);
    return '<details class="tp-day" data-wk="' + wk + '" data-day="' + dayIdx + '"' + (open ? ' open' : '') + '>' +
      '<summary class="tp-dayh' + (today ? ' today' : '') + '"><b>' + esc(label) + '</b> <span>' + esc(dateLbl) + (today ? ' · Today' : '') + '</span></summary>' +
      '<div class="tp-dayb" data-drop="' + wk + '|' + dayIdx + '">' +
      '<table class="tp-table"><thead><tr>' +
      '<th>Start</th><th>End</th><th>Activity</th><th>Dealer / location</th><th>Duration</th><th>Status</th><th></th>' +
      '</tr></thead><tbody>' + rows + '</tbody></table></div></details>';
  }

  function weekHTML(wk) {
    var emptyBanner = '';
    try {
      if (typeof global.teamIsNone === 'function' && global.teamIsNone()) {
        emptyBanner = '<div class="kb-empty-sel">Select a team member to view their travel plan.</div>';
      }
    } catch (e) {}
    if (wk === 'remote') {
      /* Remote / Exports stays on the classic kanban cards. */
      return typeof global.kanbanWeekHTML === 'function' ? global.kanbanWeekHTML(wk) : emptyBanner;
    }
    var terr = global.terr;
    var ds = global.dealersIn(terr).filter(function (d) { return global.ASSIGN[d.id] === wk && global.teamFilterMatch('d', d.id); });
    var wlogi = global.LOGI.filter(function (x) { return x.terr === terr && x.wk === wk && global.teamFilterMatch('m', x.id); });
    var xw = global.XVISITS.filter(function (x) { return x.terr === terr && x.wk === wk && global.teamFilterMatch('x', x.id); });
    var labs = global.dayLabels(wk);
    var TL = global.tlCompute(terr, wk);
    var seqIdx = {};
    (TL.seq || []).forEach(function (s, i) { seqIdx[s.key] = i; });
    var entryKey = function (e) {
      return e.k === 'v' ? ('d:' + e.d.id) : (e.k === 'x' ? ('x:' + e.x.id) : ('m:' + e.x.id));
    };
    var html = emptyBanner + '<div class="tp-wrap" data-tpwk="' + wk + '">';
    html += subnavHTML();
    if (TAB === 'callsheet') {
      html += callSheetHTML(wk, ds, xw, labs);
      return html + '</div>';
    }
    if (TAB === 'bookings') {
      html += '<div class="tp-pane"><p class="tp-muted">Booking requirements for the executive assistant use the existing Coordination workspace and trip Ready-to-Book flow. Open <b>Coordination</b> in the main nav for the full EA queue.</p>' +
        '<button type="button" class="tp-add" data-tpcoord="1">Open Coordination</button></div></div>';
      return html;
    }
    if (TAB === 'prospecting') {
      html += '<div class="tp-pane"><p class="tp-muted">Phase 2: available windows between visits will appear here. For now use Map → New (pipeline) or + Add → Prospect visit.</p></div></div>';
      return html;
    }
    if (TAB === 'notes') {
      html += '<div class="tp-pane"><textarea class="tp-notes" data-tpnotes="' + wk + '" placeholder="Trip notes…">' +
        esc((((global.STOPX || {})['_trip_' + terr + '_' + wk] || {}).notes) || '') +
        '</textarea></div></div>';
      return html;
    }

    /* Needs a day */
    var nodv = ds.filter(function (d) { return global.DAY[d.id] == null || global.DAY[d.id] >= labs.length; })
      .map(function (d) { return { k: 'v', d: d, t: global.TIME[d.id] || '99' }; });
    var nodl = wlogi.filter(function (x) { return x.day == null || x.day >= labs.length; })
      .map(function (x) { return { k: 'l', x: x, t: x.time || '99' }; });
    var nodx = xw.filter(function (x) { return x.day == null || x.day >= labs.length; })
      .map(function (x) { return { k: 'x', x: x, t: x.time || '99' }; });
    var nod = nodv.concat(nodl).concat(nodx);
    if (nod.length) {
      html += daySectionHTML(wk, 'none', 'Needs a day', '', false, nod, TL, seqIdx, entryKey);
    }
    labs.forEach(function (l, i) {
      var ev = ds.filter(function (d) { return global.DAY[d.id] === i; }).map(function (d) { return { k: 'v', d: d, t: global.TIME[d.id] || '99' }; });
      var el = wlogi.filter(function (x) { return x.day === i; }).map(function (x) { return { k: 'l', x: x, t: x.time || '99' }; });
      var ex = xw.filter(function (x) { return x.day === i; }).map(function (x) { return { k: 'x', x: x, t: x.time || '99' }; });
      var entries = ev.concat(el).concat(ex).sort(function (a, b) {
        var ia = seqIdx[entryKey(a)], ib = seqIdx[entryKey(b)];
        if (ia != null && ib != null) return ia - ib;
        if (ia != null) return -1;
        if (ib != null) return 1;
        return a.t.localeCompare(b.t);
      });
      var today = (wk === global.wkCurrent() && i === (global.mobToday ? global.mobToday(wk) : -1));
      html += daySectionHTML(wk, i, l[0], l[1], today, entries, TL, seqIdx, entryKey);
    });
    html += '<div class="tp-assist"><label>Trip assistant</label>' +
      '<input type="text" id="tpAssist" placeholder="e.g. Dance Farm Supply is confirmed · Move Dry Creek to 8am" disabled title="Phase 3 — natural language editing">' +
      '<span class="tp-muted">Coming in Phase 3</span></div>';
    html += '</div>';
    return html;
  }

  function subnavHTML() {
    var tabs = [
      { id: 'itinerary', label: 'Itinerary' },
      { id: 'callsheet', label: 'Call Sheet' },
      { id: 'prospecting', label: 'Prospecting' },
      { id: 'bookings', label: 'Bookings' },
      { id: 'notes', label: 'Trip Notes' },
    ];
    return '<nav class="tp-subnav" aria-label="Trip views">' +
      tabs.map(function (t) {
        return '<button type="button" class="tp-tab' + (TAB === t.id ? ' on' : '') + '" data-tptab="' + t.id + '">' + esc(t.label) + '</button>';
      }).join('') +
      '</nav>';
  }

  function callSheetHTML(wk, ds, xw, labs) {
    var rows = [];
    function pushVisit(v, dayIdx) {
      if (!v) return;
      var ref = v.ref;
      var st = normalizeStatus((global.APPTMETA && global.APPTMETA[ref] && (global.APPTMETA[ref].richStatus || global.APPTMETA[ref].status)) || v.apptStatus, v.done);
      var sf = null;
      try { sf = global.sfLookup ? global.sfLookup(v.dealer) : null; } catch (e) {}
      var phone = (sf && (sf.contactMobile || sf.contactPhone)) || '';
      var email = (sf && sf.contactEmail) || '';
      var contact = (sf && sf.contactName) || '';
      var dayLab = (dayIdx != null && labs[dayIdx]) ? labs[dayIdx][0] + ' ' + labs[dayIdx][1] : '—';
      rows.push({
        day: dayLab, time: v.time || '', name: v.name, contact: contact, phone: phone, email: email,
        status: st, note: contactNote(ref), ref: ref, dealerId: v.dealer && v.dealer.id,
      });
    }
    ds.forEach(function (d) {
      pushVisit(global.dvViewInitial(d, wk), global.DAY[d.id]);
    });
    xw.forEach(function (x) {
      pushVisit(global.dvViewX(x), x.day);
    });
    rows.sort(function (a, b) { return String(a.day).localeCompare(String(b.day)) || String(a.time).localeCompare(String(b.time)); });
    var body = rows.map(function (r) {
      var sm = statusMeta(r.status);
      return '<tr data-tpref="' + esc(r.ref) + '">' +
        '<td>' + esc(r.day) + '</td>' +
        '<td>' + esc(r.time ? t12(r.time) : '—') + '</td>' +
        '<td>' + esc(r.name) + '</td>' +
        '<td>' + esc(r.contact || '—') + '</td>' +
        '<td>' + (r.phone ? ('<a href="tel:' + esc(r.phone) + '">' + esc(r.phone) + '</a>') : '—') + '</td>' +
        '<td>' + statusSelect(r.ref, r.status) + '</td>' +
        '<td><input class="tp-inp" data-tpnote="' + esc(r.ref) + '" value="' + esc(r.note) + '" placeholder="Call notes"></td>' +
        '<td class="tp-actions">' +
        (r.phone ? '<a class="tp-act" href="tel:' + esc(r.phone) + '">Call</a>' : '') +
        (r.phone ? '<a class="tp-act" href="sms:' + esc(r.phone) + '">Text</a>' : '') +
        (r.email ? '<a class="tp-act" href="mailto:' + esc(r.email) + '">Email</a>' : '') +
        (r.dealerId ? '<button type="button" class="tp-act" data-tpsfid="' + esc(r.dealerId) + '">SF</button>' : '') +
        '</td></tr>';
    }).join('') || '<tr><td colspan="8" class="tp-muted">No dealer visits this week.</td></tr>';
    return '<div class="tp-pane"><div class="tp-filters">' +
      '<label><input type="checkbox" id="tpOutstanding"> Outstanding only</label></div>' +
      '<table class="tp-table callsheet"><thead><tr>' +
      '<th>Date</th><th>Time</th><th>Dealer</th><th>Contact</th><th>Phone</th><th>Status</th><th>Notes</th><th></th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>';
  }

  function openAddModal(wk, day) {
    var wrap = document.createElement('div');
    wrap.className = 'modalbg';
    var typeOpts = ADD_TYPES.map(function (t) {
      return '<option value="' + t.id + '">' + esc(t.label) + '</option>';
    }).join('');
    wrap.innerHTML =
      '<div class="modalbox" style="width:min(440px,94vw)" role="dialog" aria-label="Add activity">' +
      '<div class="mh"><div class="mt">Add activity</div><button class="mclose" id="tpAddX">×</button></div>' +
      '<div style="padding:12px 16px;font-size:13px">' +
      '<label style="display:block;margin-bottom:8px">Type<select id="tpAddType" style="width:100%;margin-top:4px">' + typeOpts + '</select></label>' +
      '<div id="tpAddFields"></div>' +
      '<div class="pbErr" id="tpAddErr" style="color:#b42318;font-size:12px;margin-top:8px"></div>' +
      '</div>' +
      '<div style="padding:10px 16px;display:flex;gap:8px;justify-content:flex-end;border-top:1px solid #e5e7eb">' +
      '<button type="button" class="kbb" id="tpAddCancel">Cancel</button>' +
      '<button type="button" class="kbb primary" id="tpAddSave" style="background:var(--aq-red);color:#fff;border-color:var(--aq-red)">Add</button>' +
      '</div></div>';
    document.body.appendChild(wrap);
    function close() { wrap.remove(); }
    wrap.querySelector('#tpAddX').onclick = close;
    wrap.querySelector('#tpAddCancel').onclick = close;
    wrap.addEventListener('click', function (e) { if (e.target === wrap) close(); });

    function paintFields() {
      var ty = wrap.querySelector('#tpAddType').value;
      var host = wrap.querySelector('#tpAddFields');
      if (ty === 'dealer' || ty === 'prospect') {
        host.innerHTML =
          '<label style="display:block;margin-bottom:8px">Dealer / prospect' +
          '<input id="tpAddDealerQ" placeholder="Search Salesforce dealers…" style="width:100%;margin-top:4px;height:32px;padding:0 8px" autocomplete="off">' +
          '<input type="hidden" id="tpAddDealerId">' +
          '<div id="tpAddDealerHits" style="max-height:160px;overflow:auto;border:1px solid #e5e7eb;border-radius:4px;margin-top:4px"></div>' +
          '<div style="margin-top:4px;font-size:11px;color:#6b7280">SF address fills automatically — no manual address entry.</div></label>' +
          '<div style="display:flex;gap:8px">' +
          '<label style="flex:1">Start<input id="tpAddTime" placeholder="9am" style="width:100%;height:32px"></label>' +
          '<label style="flex:1">Duration<input id="tpAddDur" placeholder="90m" value="90m" style="width:100%;height:32px"></label>' +
          '</div>' +
          '<label style="display:block;margin-top:8px">Purpose<input id="tpAddPurpose" style="width:100%;height:32px"></label>' +
          '<label style="display:block;margin-top:8px">Status<select id="tpAddStatus" style="width:100%;height:32px">' +
          APPT_STATUSES.map(function (s) { return '<option value="' + s.id + '">' + esc(s.label) + '</option>'; }).join('') +
          '</select></label>';
        var q = host.querySelector('#tpAddDealerQ');
        var hits = host.querySelector('#tpAddDealerHits');
        var hid = host.querySelector('#tpAddDealerId');
        function runSearch() {
          var list = searchDealers(q.value, 10);
          hits.innerHTML = list.map(function (d) {
            var addr = d.address || d.loc || '';
            return '<button type="button" class="tp-hit" data-id="' + esc(d.id) + '" style="display:block;width:100%;text-align:left;padding:6px 8px;border:0;border-bottom:1px solid #f3f4f6;background:#fff;cursor:pointer">' +
              '<b>' + esc(d.name) + '</b> ' + sfBadge(d) + '<div style="font-size:11px;color:#6b7280">' + esc(addr) + (d.territory ? (' · ' + esc(d.territory)) : '') + '</div></button>';
          }).join('') || '<div style="padding:8px;color:#9ca3af;font-size:12px">No matches</div>';
          hits.querySelectorAll('[data-id]').forEach(function (b) {
            b.onclick = function () {
              hid.value = b.dataset.id;
              var d = list.filter(function (x) { return x.id === b.dataset.id; })[0];
              q.value = d ? d.name : b.dataset.id;
              hits.innerHTML = '<div style="padding:6px 8px;font-size:12px;color:#15803d">Linked · address from Salesforce</div>';
            };
          });
        }
        q.addEventListener('input', runSearch);
        runSearch();
      } else {
        host.innerHTML =
          '<label style="display:block;margin-bottom:8px">Name / place<input id="tpAddName" style="width:100%;height:32px"></label>' +
          '<div style="display:flex;gap:8px">' +
          '<label style="flex:1">Start<input id="tpAddTime" placeholder="9am" style="width:100%;height:32px"></label>' +
          '<label style="flex:1">Duration<input id="tpAddDur" placeholder="60m" value="60m" style="width:100%;height:32px"></label>' +
          '</div>';
      }
    }
    wrap.querySelector('#tpAddType').onchange = paintFields;
    paintFields();

    wrap.querySelector('#tpAddSave').onclick = function () {
      var err = wrap.querySelector('#tpAddErr');
      err.textContent = '';
      var ty = wrap.querySelector('#tpAddType').value;
      var timeEl = wrap.querySelector('#tpAddTime');
      var durEl = wrap.querySelector('#tpAddDur');
      var time = '';
      if (timeEl && timeEl.value.trim()) {
        var p = global.parseTimeLoose(timeEl.value);
        if (p && typeof p === 'object' && p.ambiguous) { err.textContent = 'Add am/pm to the start time'; return; }
        if (p == null) { err.textContent = 'Invalid start time'; return; }
        time = p;
      }
      var dur = durEl ? global.normDur(global.parseDur(durEl.value)) : 60;
      if (ty === 'dealer' || ty === 'prospect') {
        var id = wrap.querySelector('#tpAddDealerId').value;
        if (!id) { err.textContent = 'Select a Salesforce dealer or prospect'; return; }
        var createdRef = global.createVisit(id, 'visit', wk, day === 'none' ? null : day, { chain: false });
        if (!createdRef) {
          /* Rep pick deferred createVisit — close and let the existing flow finish. */
          close();
          return;
        }
        if (time) {
          if (createdRef.charAt(0) === 'i') global.TIME[id] = time;
          else {
            var xx = global.XVISITS.filter(function (v) { return v.id === createdRef.slice(2); })[0];
            if (xx) xx.time = time;
          }
        }
        if (dur) {
          if (createdRef.charAt(0) === 'i') global.DUR[id] = dur;
          else {
            var xy = global.XVISITS.filter(function (v) { return v.id === createdRef.slice(2); })[0];
            if (xy) xy.dur = dur;
          }
        }
        var purpose = (wrap.querySelector('#tpAddPurpose') || {}).value;
        if (purpose) {
          if (createdRef.charAt(0) === 'i') {
            global.STOPX[id] = global.STOPX[id] || {};
            global.STOPX[id].notes = purpose;
          } else {
            var xz = global.XVISITS.filter(function (v) { return v.id === createdRef.slice(2); })[0];
            if (xz) xz.notes = purpose;
          }
        }
        var st = (wrap.querySelector('#tpAddStatus') || {}).value || 'not_contacted';
        setRichStatus(createdRef, st);
        try { global.savePlan(); global.refreshPlanner(); } catch (e) {}
        close();
        return;
      }
      /* travel / other → LOGI */
      var logiType = ty;
      if (ty === 'event') logiType = 'tradeshow';
      if (ty === 'meeting' || ty === 'personal') logiType = 'other';
      if (ty === 'flight_in' || ty === 'flight_out' || ty === 'hotel' || ty === 'rental_pickup' || ty === 'rental_return' || ty === 'other') {
        /* ok */
      }
      var name = ((wrap.querySelector('#tpAddName') || {}).value || '').trim() || ADD_TYPES.filter(function (t) { return t.id === ty; })[0].label;
      var item = {
        id: 'LG_' + Date.now().toString(36),
        type: logiType,
        terr: global.terr,
        wk: wk,
        day: day === 'none' ? null : day,
        time: time || '',
        dur: dur || 60,
        name: name,
        address: '',
        lat: null,
        lon: null,
      };
      global.LOGI.push(item);
      try {
        if (typeof global.teamStampNew === 'function') global.teamStampNew('m', item.id);
      } catch (e) {}
      try { global.savePlan(); global.refreshPlanner(); } catch (e) {}
      close();
    };
  }

  function wire(host) {
    if (!host) return;
    host.querySelectorAll('.tp-day').forEach(function (d) {
      d.addEventListener('toggle', function () {
        DAY_OPEN[d.dataset.wk + '|' + d.dataset.day] = d.open;
      });
    });
    host.querySelectorAll('[data-tptab]').forEach(function (b) {
      b.onclick = function () {
        TAB = b.dataset.tptab;
        try { global.refreshPlanner(); } catch (e) {}
      };
    });
    host.querySelectorAll('[data-tpadd]').forEach(function (b) {
      b.onclick = function () {
        var p = b.dataset.tpadd.split('|');
        openAddModal(p[0] === 'remote' ? 'remote' : parseInt(p[0], 10), p[1] === 'none' ? 'none' : parseInt(p[1], 10));
      };
    });
    host.querySelectorAll('[data-tpstatus]').forEach(function (sel) {
      sel.onchange = function () {
        setRichStatus(sel.dataset.tpstatus, sel.value);
      };
    });
    host.querySelectorAll('[data-tpnote]').forEach(function (inp) {
      inp.onchange = function () {
        setContactNote(inp.dataset.tpnote, inp.value);
        try { global.savePlan(); } catch (e) {}
      };
    });
    host.querySelectorAll('[data-tptime]').forEach(function (inp) {
      inp.onchange = function () {
        var ref = inp.dataset.tptime;
        var st = global.apptStatusOf(ref);
        if (st && st.confirmed && !confirm('This appointment is confirmed. Change the time anyway?')) {
          try { global.refreshPlanner(); } catch (e) {}
          return;
        }
        var p = global.parseTimeLoose(inp.value);
        if (p && typeof p === 'object' && p.ambiguous) {
          global.askAmPm(p, function (resolved) {
            if (!resolved) return;
            applyTime(ref, resolved);
          });
          return;
        }
        if (p == null && inp.value.trim()) return;
        applyTime(ref, p || '');
      };
    });
    host.querySelectorAll('[data-tpdur]').forEach(function (inp) {
      inp.onchange = function () {
        var ref = inp.dataset.tpdur;
        var st = global.apptStatusOf(ref);
        if (st && st.confirmed && !confirm('This appointment is confirmed. Change the duration anyway?')) {
          try { global.refreshPlanner(); } catch (e) {}
          return;
        }
        var n = global.normDur(global.parseDur(inp.value));
        if (n == null) return;
        applyDur(ref, n);
      };
    });
    host.querySelectorAll('[data-tpref]').forEach(function (tr) {
      tr.addEventListener('click', function (e) {
        if (e.target.closest('input,select,button,a')) return;
        HIGHLIGHT = tr.dataset.tpref;
        host.querySelectorAll('.tp-row').forEach(function (r) { r.classList.toggle('on', r.dataset.tpref === HIGHLIGHT); });
        try {
          if (global._wkMap && HIGHLIGHT) {
            /* soft: open matching popup if marker exists */
            var key = HIGHLIGHT.charAt(0) === 'i' ? ('d:' + HIGHLIGHT.slice(2)) :
              (HIGHLIGHT.charAt(0) === 'x' ? ('x:' + HIGHLIGHT.slice(2)) : ('m:' + HIGHLIGHT.slice(2)));
            global._tpMapFocusKey = key;
          }
        } catch (err) {}
      });
    });
    host.querySelectorAll('[data-tpcoord]').forEach(function (b) {
      b.onclick = function () {
        try { if (global.setWorkspace) global.setWorkspace('coord'); } catch (e) {}
      };
    });
    host.querySelectorAll('[data-tpedit]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        var ref = b.dataset.tpedit;
        HIGHLIGHT = ref;
        host.querySelectorAll('.tp-row').forEach(function (r) {
          r.classList.toggle('on', r.dataset.tpref === HIGHLIGHT);
        });
        try {
          if (typeof global.openDealerDetail === 'function' && ref.charAt(0) === 'i') {
            global.openDealerDetail(ref.slice(2));
          } else if (typeof global.dvToggleExpand === 'function' && (ref.charAt(0) === 'i' || ref.charAt(0) === 'x')) {
            /* Fall back: nothing to expand in table mode — focus status cell. */
            var row = host.querySelector('[data-tpref="' + ref + '"]');
            var sel = row && row.querySelector('[data-tpstatus]');
            if (sel) sel.focus();
          }
        } catch (err) {}
      };
    });
    host.querySelectorAll('[data-tpsfid]').forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        var id = b.dataset.tpsfid;
        try {
          if (typeof global.openSalesforceAccount === 'function') global.openSalesforceAccount(id);
          else if (typeof global.openDealerDetail === 'function') global.openDealerDetail(id);
          else if (id && /^[a-zA-Z0-9]{15,18}$/.test(id)) {
            window.open('https://login.salesforce.com/' + id, '_blank', 'noopener');
          }
        } catch (err) {}
      };
    });
    var notes = host.querySelector('[data-tpnotes]');
    if (notes) {
      notes.onchange = function () {
        var wk = notes.dataset.tpnotes;
        var k = '_trip_' + global.terr + '_' + wk;
        global.STOPX[k] = global.STOPX[k] || {};
        global.STOPX[k].notes = notes.value;
        try { global.savePlan(); } catch (e) {}
      };
    }
    var out = host.querySelector('#tpOutstanding');
    if (out) {
      out.onchange = function () {
        host.querySelectorAll('.callsheet tbody tr').forEach(function (tr) {
          var sel = tr.querySelector('[data-tpstatus]');
          var st = sel ? sel.value : '';
          var hide = out.checked && (st === 'confirmed' || st === 'completed' || st === 'cancelled');
          tr.style.display = hide ? 'none' : '';
        });
      };
    }
    try { if (typeof global.hydrateDriveRows === 'function') global.hydrateDriveRows(); } catch (e) {}
  }

  function applyTime(ref, time) {
    var kind = ref.slice(0, 1), id = ref.slice(2);
    if (kind === 'i') global.TIME[id] = time;
    else if (kind === 'x') {
      var x = global.XVISITS.filter(function (v) { return v.id === id; })[0];
      if (x) x.time = time;
    } else if (kind === 'm') {
      var it = global.LOGI.filter(function (v) { return v.id === id; })[0];
      if (it) it.time = time;
    }
    try { if (global.apptFlagReconfirmIfNeeded) global.apptFlagReconfirmIfNeeded(ref); } catch (e) {}
    try { global.savePlan(); global.refreshPlanner(); } catch (e) {}
  }
  function applyDur(ref, dur) {
    var kind = ref.slice(0, 1), id = ref.slice(2);
    if (kind === 'i') global.DUR[id] = dur;
    else if (kind === 'x') {
      var x = global.XVISITS.filter(function (v) { return v.id === id; })[0];
      if (x) x.dur = dur;
    } else if (kind === 'm') {
      var it = global.LOGI.filter(function (v) { return v.id === id; })[0];
      if (it) it.dur = dur;
    }
    try { if (global.apptFlagReconfirmIfNeeded) global.apptFlagReconfirmIfNeeded(ref); } catch (e) {}
    try { global.savePlan(); global.refreshPlanner(); } catch (e) {}
  }

  function renderInto(weeksEl, wk) {
    if (!weeksEl) return;
    weeksEl.className = 'weeks kb-list tp-mode';
    weeksEl.innerHTML = (typeof global.teamRepBannerHTML === 'function' ? global.teamRepBannerHTML() : '') + weekHTML(wk);
    wire(weeksEl);
  }

  global.AQPlanner = {
    weekHTML: weekHTML,
    renderInto: renderInto,
    setTab: function (t) { TAB = t; },
    getTab: function () { return TAB; },
    searchDealers: searchDealers,
    APPT_STATUSES: APPT_STATUSES,
    normalizeStatus: normalizeStatus,
    setRichStatus: setRichStatus,
  };
})(typeof window !== 'undefined' ? window : global);
