#!/usr/bin/env node
/* Phase 1 travel-planner.js unit checks (no DOM / no Salesforce). */
var fs = require('fs');
var path = require('path');
var vm = require('vm');

var fails = [];
function assert(name, cond) {
  if (!cond) {
    fails.push(name);
    console.log('FAIL  ' + name);
  } else {
    console.log('PASS  ' + name);
  }
}

var src = fs.readFileSync(path.join(__dirname, '..', 'travel-planner.js'), 'utf8');
var sandbox = {
  console: console,
  window: {},
  global: {},
};
sandbox.window = sandbox;
sandbox.global = sandbox;

/* Minimal stubs the module reads at call time */
sandbox.esc = function (s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
};
sandbox.t12s = function (t) { return t; };
sandbox.addMin = function (t, m) {
  var p = String(t || '00:00').split(':');
  var mins = (+p[0] || 0) * 60 + (+p[1] || 0) + (+m || 0);
  mins = ((mins % 1440) + 1440) % 1440;
  var h = Math.floor(mins / 60), mm = mins % 60;
  return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
};
sandbox.fmtDur = function (m) {
  if (m >= 60 && m % 60 === 0) return (m / 60) + 'h';
  if (m >= 60) return Math.floor(m / 60) + 'h ' + (m % 60) + 'm';
  return m + 'm';
};
sandbox.APPT = {};
sandbox.APPTMETA = {};
sandbox.XVISITS = [];
sandbox.ASSIGN = {};
sandbox.DAY = {};
sandbox.TIME = {};
sandbox.DUR = {};
sandbox.LOGI = [];
sandbox.STOPX = {};
sandbox.DEALERS = [
  { id: '001AAA', name: 'Dance Farm Supply', loc: 'OH', address: '123 Main St, Marysville, OH', territory: 'Central', _source: 'salesforce', sfAccountId: '001AAA' },
  { id: '001BBB', name: "D&J Sales and Service", loc: 'OH', address: '456 Oak Ave, Cadiz, OH', territory: 'Central', _source: 'salesforce', sfAccountId: '001BBB' },
  { id: 'local1', name: 'Local Only Dealer', loc: 'WV', address: '', territory: 'East' },
];
sandbox.SF_BY_ID = {
  '001AAA': sandbox.DEALERS[0],
  '001BBB': sandbox.DEALERS[1],
};
sandbox.planningUniverse = function () { return sandbox.DEALERS.slice(); };
sandbox.sfLookup = function (d) {
  if (!d) return null;
  return sandbox.SF_BY_ID[d.id] || sandbox.SF_BY_ID[d.sfAccountId] || null;
};
sandbox.apptStatusOf = function (ref) {
  var meta = sandbox.APPTMETA[ref] || {};
  var rich = meta.richStatus || meta.status || 'planned';
  if (rich === 'confirmed' || rich === 'completed') return { status: rich, confirmed: true, meta: meta };
  return { status: rich === 'planned' ? 'planned' : rich, confirmed: false, meta: meta };
};
sandbox.setApptStatus = function (ref, status) {
  sandbox.APPTMETA[ref] = sandbox.APPTMETA[ref] || {};
  sandbox.APPTMETA[ref].richStatus = status;
  sandbox.APPTMETA[ref].status = (status === 'confirmed' || status === 'completed') ? status : status;
  if (status === 'confirmed' || status === 'completed') {
    if (ref.charAt(0) === 'i') sandbox.APPT[ref.slice(2)] = true;
  } else {
    if (ref.charAt(0) === 'i') delete sandbox.APPT[ref.slice(2)];
  }
  sandbox._lastStatus = { ref: ref, status: status };
};
sandbox.savePlan = function () { sandbox._saved = true; };
sandbox.refreshPlanner = function () { sandbox._refreshed = true; };

vm.runInNewContext(src, sandbox);

var AQ = sandbox.AQPlanner;
assert('AQPlanner exported', !!(AQ && typeof AQ.weekHTML === 'function'));
assert('has 7 appointment statuses', AQ.APPT_STATUSES && AQ.APPT_STATUSES.length === 7);

assert('normalize planned→not_contacted', AQ.normalizeStatus('planned', false) === 'not_contacted');
assert('normalize confirmed stays', AQ.normalizeStatus('confirmed', true) === 'confirmed');
assert('normalize awaiting_confirmation', AQ.normalizeStatus('awaiting_confirmation', false) === 'awaiting');
assert('normalize call_back_required', AQ.normalizeStatus('call_back_required', false) === 'callback');

var hits = AQ.searchDealers('Dance', 5);
assert('search finds Dance Farm Supply', hits.length >= 1 && hits[0].name === 'Dance Farm Supply');
assert('search is case-insensitive', AQ.searchDealers('dance', 5).length >= 1);
assert('search empty returns pool slice', AQ.searchDealers('', 2).length === 2);

sandbox._lastStatus = null;
AQ.setRichStatus('i:001AAA', 'awaiting');
assert('setRichStatus stores awaiting', sandbox._lastStatus && sandbox._lastStatus.status === 'awaiting');
assert('awaiting does not confirm APPT', !sandbox.APPT['001AAA']);

AQ.setRichStatus('i:001AAA', 'confirmed');
assert('confirmed sets APPT wire', !!sandbox.APPT['001AAA']);
assert('confirmed status', sandbox.APPTMETA['i:001AAA'].richStatus === 'confirmed');

AQ.setRichStatus('i:001AAA', 'attempting');
assert('explicit unconfirm clears APPT', !sandbox.APPT['001AAA']);

/* HTML smoke: weekHTML with stubs */
sandbox.terr = 'Central';
sandbox.dealersIn = function () { return [sandbox.DEALERS[0], sandbox.DEALERS[1]]; };
sandbox.teamFilterMatch = function () { return true; };
sandbox.teamIsNone = function () { return false; };
sandbox.dayLabels = function () {
  return [['Mon', 'Dec 1'], ['Tue', 'Dec 2'], ['Wed', 'Dec 3'], ['Thu', 'Dec 4'], ['Fri', 'Dec 5'], ['Sat', 'Dec 6'], ['Sun', 'Dec 7']];
};
sandbox.wkCurrent = function () { return 49; };
sandbox.tlCompute = function () { return { seq: [], by: {} }; };
sandbox.legRowHTML = function () { return ''; };
sandbox.dvViewInitial = function (d) {
  return { ref: 'i:' + d.id, name: d.name, time: '08:00', dur: 90, dealer: d, done: false, apptStatus: 'planned' };
};
sandbox.dvViewX = function () { return null; };
sandbox.ASSIGN = { '001AAA': 49, '001BBB': 49 };
sandbox.DAY = { '001AAA': 0, '001BBB': 3 };
sandbox.TIME = { '001AAA': '08:00', '001BBB': '08:00' };
sandbox.DUR = { '001AAA': 120, '001BBB': 60 };
sandbox.dealerLocated = function (d) { return !!(d && d.address); };

var html = AQ.weekHTML(49);
assert('weekHTML renders day tables', html.indexOf('tp-table') >= 0 && html.indexOf('tp-day') >= 0);
assert('weekHTML has Add buttons', html.indexOf('data-tpadd=') >= 0);
assert('weekHTML has SF badge', html.indexOf('tp-sf') >= 0);
assert('weekHTML has subnav tabs', html.indexOf('Call Sheet') >= 0 && html.indexOf('Bookings') >= 0);
assert('weekHTML includes dealer names', html.indexOf('Dance Farm Supply') >= 0);

AQ.setTab('callsheet');
var cs = AQ.weekHTML(49);
assert('call sheet tab renders', cs.indexOf('callsheet') >= 0);
assert('call sheet has Outstanding filter', cs.indexOf('tpOutstanding') >= 0);
assert('call sheet has note inputs', cs.indexOf('data-tpnote') >= 0);

if (fails.length) {
  console.error('\n' + fails.length + ' test(s) failed');
  process.exit(1);
}
console.log('\nAll travel-planner tests passed');
process.exit(0);
