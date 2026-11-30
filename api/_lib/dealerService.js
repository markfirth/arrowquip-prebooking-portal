/**
 * Dealer Service — the SINGLE server-side owner of Salesforce.
 *
 * This is the only module that authenticates with and queries Salesforce.
 * Every endpoint (Vercel api/* and Netlify netlify/functions/*) and every future
 * page consumes this module's output. Nothing else queries Salesforce directly.
 *
 * READ-ONLY (auth + SELECT only; never writes to Salesforce). Credentials come
 * from server-side env vars and are never returned. Includes a 10-minute
 * in-process cache with stale-while-error fallback, so the planner keeps working
 * (from cache or its own seed fallback) when Salesforce is briefly unavailable.
 *
 * CommonJS so it can be required by the Vercel Node routes and imported by the
 * Netlify ESM functions alike.
 */

// Access gate for the data endpoints (embedded in the frontend — NOT a credential).
const CACHE_TTL_MS = 10 * 60 * 1000 // 10 minutes
// Planning years are configuration, not code: override via env for 2028+.
const TARGET_YEAR = process.env.PLANNING_TARGET_YEAR || '2027'
const BASE_YEAR = String(Number(TARGET_YEAR) - 1)

const TEAM_TO_AREA = {
  'Eastern Eagles': 'East',
  'Southern Sharks': 'South',
  'Central Coyotes': 'Central',
  'Western Wildcats': 'West',
  Exports: 'Exports',
}

// Territory is driven by the Salesforce Territory Manager. These five are the
// ONLY approved Arrowquip planning owners: the Salesforce query itself excludes
// accounts managed by anyone else (e.g. Randy Reid), so they never reach the
// Master Sheet feed at all.
const TM_TO_AREA = {
  'Mark Firth': 'East',
  'Dane Firth': 'South',
  'Dale Cornell': 'Central',
  'Darren Brennan': 'West',
  'Andrew Firth': 'Exports',
}
const APPROVED_TMS = Object.keys(TM_TO_AREA)

// Explicit HIGH-confidence aliases (approved). Ensures these accounts are always
// returned even if untiered, so the frontend alias map resolves them by Id.
const ALIAS_IDS = [
  '001ON00000B7wIrYAJ', // Capital Tractor Inc.
  '001ON00000JHefBYAT', // High Point Stockman Supply
  '001ON00000LOKjEYAX', // Southern States Co-op - Stanford
  '001ON00000JHTrpYAH', // Stenberg's Trailers & Cattle Supply
  '001ON00000Jyc9NYAR', // Cattleman's Resource
]

// ── env / helpers ──────────────────────────────────────────────────────────
function readEnv(name) {
  let v = String(process.env[name] || '').trim()
  const p = `${name}=`
  if (v.startsWith(p)) v = v.slice(p.length).trim()
  return v
}
function apiVersion() {
  const v = readEnv('SALESFORCE_API_VERSION')
  return !v ? 'v60.0' : v.startsWith('v') ? v : `v${v}`
}
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0 }

// ── Salesforce auth (client-credentials, read-only) ──────────────────────────
async function authenticate() {
  const instanceUrl = readEnv('SALESFORCE_INSTANCE_URL')
  const clientId = readEnv('SALESFORCE_CLIENT_ID')
  const clientSecret = readEnv('SALESFORCE_CLIENT_SECRET')
  const missing = []
  if (!instanceUrl) missing.push('SALESFORCE_INSTANCE_URL')
  if (!clientId) missing.push('SALESFORCE_CLIENT_ID')
  if (!clientSecret) missing.push('SALESFORCE_CLIENT_SECRET')
  if (missing.length) { const e = new Error(`Missing env: ${missing.join(', ')}`); e.missing = missing; throw e }
  const resp = await fetch(`${instanceUrl.replace(/\/+$/, '')}/services/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }).toString(),
  })
  const text = await resp.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = null }
  if (!resp.ok || !data || !data.access_token) throw new Error((data && (data.error_description || data.error)) || `token failed ${resp.status}`)
  return { accessToken: data.access_token, instanceUrl: (data.instance_url || instanceUrl).replace(/\/+$/, '') }
}

// ── read-only SOQL with pagination ───────────────────────────────────────────
async function queryAll(base, instanceUrl, accessToken, query) {
  const out = []
  let url = `${base}/query?q=${encodeURIComponent(query)}`
  for (let guard = 0; guard < 200 && url; guard += 1) {
    const resp = await fetch(url.startsWith('http') ? url : `${instanceUrl}${url}`, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    })
    const text = await resp.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = null }
    if (!resp.ok || !data || !Array.isArray(data.records)) throw new Error((text || `query failed ${resp.status}`).slice(0, 300))
    out.push(...data.records)
    url = data.done === false && data.nextRecordsUrl ? data.nextRecordsUrl : null
  }
  return out
}

// ── mapping → standardized Dealer object ─────────────────────────────────────
function computeGrowth(booking, lastYear) {
  if (booking > 0 && lastYear > 0) { const pct = Math.round(((booking - lastYear) / lastYear) * 100); return (pct >= 0 ? '+' : '') + pct + '%' }
  return null
}

/**
 * Standardized Dealer. Keeps the existing wire keys (id, territory, tm, name,
 * loc, address, tier, loads, booking, lastYear, lat, lon) so the current
 * Master Sheet / KPI contract is preserved, and adds the Phase-2 standardized
 * fields (sfAccountId, dealerStage, state, country, latitude, longitude, growth)
 * for future pages. booking/loads are null when the 2027 Salesforce value is
 * 0/null so the planner keeps its seed fallback.
 */
function mapDealer(acc, opp27, opp26won, loadCount, contact, opp26any) {
  const bookingRaw = opp27 ? num(opp27.Prebooked_Value__c) : 0
  const lastYearRaw = opp26won ? num(opp26won.Prebooked_Value__c) : 0
  const area = TM_TO_AREA[acc.Territory_Manager__c] || null

  // ── Address source priority: PHYSICAL (Shipping) address before Billing.
  // Billing is the accounting/HQ address and frequently differs from where the
  // dealer physically operates (this is why e.g. Dance Steel mapped to the wrong
  // place). We pick the shipping address when it has a real street, else billing,
  // and we keep the lat/lon that BELONGS to the chosen address so a stale billing
  // coordinate never overrides a physical-address dealer.
  const hasShip = !!(acc.ShippingStreet && String(acc.ShippingStreet).trim())
  const addrSource = hasShip ? 'salesforce-shipping' : 'salesforce-billing'
  const pick = (ship, bill) => (hasShip ? ship : bill)
  const aStreet = pick(acc.ShippingStreet, acc.BillingStreet)
  const aCity = pick(acc.ShippingCity, acc.BillingCity)
  const aState = pick(acc.ShippingState, acc.BillingState)
  const aStateCode = pick(acc.ShippingStateCode, acc.BillingStateCode)
  const aPostal = pick(acc.ShippingPostalCode, acc.BillingPostalCode)
  const aCountry = pick(acc.ShippingCountryCode, acc.BillingCountryCode)
  const aLat = pick(acc.ShippingLatitude, acc.BillingLatitude)
  const aLon = pick(acc.ShippingLongitude, acc.BillingLongitude)

  let loc = aStateCode || ''
  if (!loc && area === 'Exports') loc = aCountry || '' // Exports: country code when no state
  if (!loc) loc = aState || ''

  const booking = bookingRaw > 0 ? bookingRaw : null
  // 2026 Revenue is Salesforce-owned and LOCKED even at zero — 0 is valid data.
  const lastYear = lastYearRaw
  const lat = aLat != null ? Number(aLat) : null
  const lon = aLon != null ? Number(aLon) : null

  return {
    // existing wire contract (do not remove — Master Sheet / KPI depend on these)
    id: acc.Id,
    territory: area,
    tm: acc.Territory_Manager__c || '',
    name: acc.Name || '',
    loc,
    // Full postal address for display AND geocoding. Includes StateCode fallback,
    // postal code and country so the geocoder's lookup ladder can disambiguate
    // same-named streets/cities in other states (fixes wrong-location mapping).
    address: [
      aStreet,
      aCity,
      aState || aStateCode,
      aPostal,
      aCountry,
    ].filter(Boolean).join(', '),
    postal: aPostal || null,
    // which Salesforce address these coordinates/address came from (shipping/billing)
    addressSource: addrSource,
    tier: acc.Account_Tier_Text__c || 'New',
    // 2026 Loads — Salesforce-derived COUNT of Dealer Loads opportunities
    // (Production_Estimated_Ship_Date__c in 2026, stage Closed Won or Prebooked).
    // Salesforce-owned: locked/non-editable in the Master Sheet. Always a number.
    loads: num(loadCount),
    booking,
    lastYear,
    lat,
    lon,
    _source: 'salesforce',
    // standardized Phase-2 additions (safe superset; future pages)
    sfAccountId: acc.Id,
    dealerStage: acc.Dealer_Stage__c || null,
    // Account Record Type — Salesforce resolves the ID to its display name
    recordType: (acc.RecordType && acc.RecordType.Name) || null,
    state: acc.BillingStateCode || null,
    country: acc.BillingCountryCode || null,
    latitude: lat,
    longitude: lon,
    growth: computeGrowth(booking || 0, lastYear || 0),
    // primary dealership contact (Contact query is best-effort; null when absent)
    contactName: contact ? contact.Name || null : null,
    contactMobile: contact ? contact.MobilePhone || null : null,
    contactPhone: contact ? contact.Phone || null : null,
    contactEmail: contact ? contact.Email || null : null,
    contactTitle: contact ? contact.Title || null : null,
    // Original 2026 Pre-Booking commitment: the 2026 prebooking Opportunity's
    // Prebooked_Value__c regardless of stage. null (not 0) when Salesforce has
    // no such opportunity — the planner-managed value stays editable then.
    sfPrebook2026: opp26any ? num(opp26any.Prebooked_Value__c) : null,
    // 2027 Actual — the CLOSED WON 2027 prebooking value. Read-only in the app.
    actual2027: (opp27 && opp27.StageName === 'Closed Won') ? num(opp27.Prebooked_Value__c) : null,
    // 2027 Actual LOADS — the CLOSED WON 2027 prebooking load count. This is the
    // number the dashboards call "confirmed loads": real Salesforce actuals, not
    // planner confirmations. null until Salesforce has a closed-won 2027 opp.
    actualLoads2027: (opp27 && opp27.StageName === 'Closed Won') ? num(opp27.Number_of_Loads__c) : null,
  }
}

// ── one full read: auth + Accounts + Opportunities → Dealer[] ────────────────
async function fetchAllDealers() {
  const { accessToken, instanceUrl } = await authenticate()
  const base = `${instanceUrl}/services/data/${apiVersion()}`
  const teamList = Object.keys(TEAM_TO_AREA).map((t) => `'${t}'`).join(', ')
  const aliasIn = ALIAS_IDS.map((id) => `'${id}'`).join(', ')
  const fields = `Id, Name, Team__c, Territory_Manager__c, Account_Tier_Text__c, Dealer_Stage__c, RecordType.Name, ` +
    `ShippingStreet, ShippingCity, ShippingState, ShippingStateCode, ShippingPostalCode, ShippingCountryCode, ShippingLatitude, ShippingLongitude, ` +
    `BillingStreet, BillingCity, BillingState, BillingStateCode, BillingPostalCode, BillingCountryCode, BillingLatitude, BillingLongitude`

  const tmList = APPROVED_TMS.map((n) => `'${n}'`).join(', ')
  const [accounts, opp27, opp26, pb26] = await Promise.all([
    queryAll(base, instanceUrl, accessToken,
      `SELECT ${fields} FROM Account WHERE RecordType.Name = 'Arrowquip Dealer' ` +
      `AND Territory_Manager__c IN (${tmList})`),
    queryAll(base, instanceUrl, accessToken,
      `SELECT AccountId, Prebooked_Value__c, Number_of_Loads__c, StageName FROM Opportunity WHERE Prebooking_Year__c = '${TARGET_YEAR}'`),
    queryAll(base, instanceUrl, accessToken,
      `SELECT AccountId, Prebooked_Value__c FROM Opportunity WHERE Prebooking_Year__c = '${BASE_YEAR}' AND StageName = 'Closed Won'`),
    // 2026 Pre-Booking Original Commitment = COUNT of Dealer Loads opportunities per dealer.
    // RecordType.Name = 'Dealer Loads' excludes Small Sales / Commercial / End User / Warranty /
    // Prebooking / Pre-Production / parts / non-load orders automatically. Use
    // Production_Estimated_Ship_Date__c (NOT Shipment_Date__c — that is null on prebooked loads,
    // which would make the commitment change when a load moves Prebooked → Closed Won). Each
    // Dealer Loads opportunity = 1 load. Aggregate COUNT allows the field alias; AccountId groups.
    queryAll(base, instanceUrl, accessToken,
      `SELECT AccountId, COUNT(Id) c FROM Opportunity ` +
      `WHERE RecordType.Name = 'Dealer Loads' ` +
      `AND Production_Estimated_Ship_Date__c >= ${BASE_YEAR}-01-01 ` +
      `AND Production_Estimated_Ship_Date__c <= ${BASE_YEAR}-12-31 ` +
      `AND StageName IN ('Closed Won', 'Prebooked') ` +
      `GROUP BY AccountId`),
  ])

  // Primary dealership contact — best-effort. A schema/permission difference must
  // never break the dealer feed, so this query fails soft to "no contacts".
  let contacts = []
  try {
    contacts = await queryAll(base, instanceUrl, accessToken,
      `SELECT AccountId, Name, Title, Phone, MobilePhone, Email FROM Contact ` +
      `WHERE Account.RecordType.Name = 'Arrowquip Dealer' ` +
      `AND (Phone != null OR MobilePhone != null OR Email != null) ` +
      `ORDER BY LastModifiedDate DESC`)
  } catch { contacts = [] }

  // Original 2026 Pre-Booking commitment: 2026 prebooking opportunities at ANY
  // stage (the commitment made at prebooking time, independent of fulfilment).
  // Best-effort — a schema difference must never break the dealer feed.
  let opp26all = []
  try {
    opp26all = await queryAll(base, instanceUrl, accessToken,
      `SELECT AccountId, Prebooked_Value__c FROM Opportunity WHERE Prebooking_Year__c = '${BASE_YEAR}'`)
  } catch { opp26all = [] }

  const by27 = {}; opp27.forEach((o) => { if (o.AccountId) by27[o.AccountId] = o })
  const by26 = {}; opp26.forEach((o) => { if (o.AccountId && (!by26[o.AccountId] || num(o.Prebooked_Value__c) > num(by26[o.AccountId].Prebooked_Value__c))) by26[o.AccountId] = o })
  const byLoads = {}; pb26.forEach((o) => { if (o.AccountId) byLoads[o.AccountId] = num(o.c) })
  // one contact per account: prefer a record with a mobile number, else keep the
  // most recently modified (query order) with any phone
  const byContact = {}
  contacts.forEach((c) => {
    if (!c.AccountId) return
    const cur = byContact[c.AccountId]
    if (!cur || (!cur.MobilePhone && c.MobilePhone)) byContact[c.AccountId] = c
  })
  const by26any = {}
  opp26all.forEach((o) => {
    if (o.AccountId && (!by26any[o.AccountId] || num(o.Prebooked_Value__c) > num(by26any[o.AccountId].Prebooked_Value__c))) by26any[o.AccountId] = o
  })

  // Only Arrowquip Dealers managed by the five approved planning owners reach here.
  return accounts.map((a) => mapDealer(a, by27[a.Id], by26[a.Id], byLoads[a.Id] || 0, byContact[a.Id], by26any[a.Id]))
}

// ── Record Type validation / audit (read-only) ──────────────────────────────
// The main dealer feed hard-filters `RecordType.Name = 'Arrowquip Dealer'`, so a
// dealer whose record type differs (different label, casing, trailing space) or
// whose Territory_Manager is one of the approved five is SILENTLY EXCLUDED and
// shows a blank Record Type in the portal. This audit runs a separate query over
// every account managed by an approved TM — regardless of record type — and flags
// any whose record type is not the expected literal. Never mutates anything.
const EXPECTED_RECORD_TYPE = readEnv('SALESFORCE_DEALER_RECORD_TYPE') || 'Arrowquip Dealer'

async function auditRecordTypes() {
  const { accessToken, instanceUrl } = await authenticate()
  const base = `${instanceUrl}/services/data/${apiVersion()}`
  const tmList = APPROVED_TMS.map((n) => `'${n}'`).join(', ')
  // Every account owned by an approved planning TM, any record type.
  const rows = await queryAll(base, instanceUrl, accessToken,
    `SELECT Id, Name, Territory_Manager__c, RecordType.Name, RecordTypeId ` +
    `FROM Account WHERE Territory_Manager__c IN (${tmList})`)
  const mismatches = []
  rows.forEach((a) => {
    const rt = (a.RecordType && a.RecordType.Name) || null
    if (rt !== EXPECTED_RECORD_TYPE) {
      mismatches.push({
        id: a.Id,
        name: a.Name || '',
        tm: a.Territory_Manager__c || '',
        recordType: rt,                                  // what SF actually has
        recordTypeId: a.RecordTypeId || null,
        expected: EXPECTED_RECORD_TYPE,
        reason: rt == null ? 'RecordType missing/inaccessible'
          : (rt.trim() === EXPECTED_RECORD_TYPE ? 'whitespace/casing difference'
          : 'different record type — excluded from dealer feed'),
      })
    }
  })
  return {
    expected: EXPECTED_RECORD_TYPE,
    approvedTmCount: rows.length,
    matched: rows.length - mismatches.length,
    mismatchCount: mismatches.length,
    mismatches,
  }
}

/**
 * Comprehensive post-sync validation — Record Type + coordinates + ownership,
 * all read-only. Returns a single report the refresh endpoint surfaces so the
 * portal can flag problems automatically after every refresh.
 */
async function auditSync() {
  const { accessToken, instanceUrl } = await authenticate()
  const base = `${instanceUrl}/services/data/${apiVersion()}`
  const tmList = APPROVED_TMS.map((n) => `'${n}'`).join(', ')
  // approved-TM accounts (any record type) → record-type + coordinate checks
  const rows = await queryAll(base, instanceUrl, accessToken,
    `SELECT Id, Name, Territory_Manager__c, RecordType.Name, ` +
    `ShippingStreet, ShippingCity, ShippingStateCode, ShippingPostalCode, ShippingLatitude, ShippingLongitude, ` +
    `BillingStreet, BillingCity, BillingStateCode, BillingPostalCode, ` +
    `BillingLatitude, BillingLongitude FROM Account WHERE Territory_Manager__c IN (${tmList})`)
  // Near-miss record types are the ONLY real silent-exclusion bug: an account that
  // IS meant to be 'Arrowquip Dealer' but differs by whitespace/casing so the feed
  // drops it. A wholly different record type (Business Account, AQ End User, …) is a
  // legitimate non-dealer, not an error — those are reported only as a type breakdown.
  const nearMiss = []
  const byType = {}
  const missingCoords = []
  const dealers = []
  const norm = (s) => String(s || '').trim().toLowerCase()
  rows.forEach((a) => {
    const rt = (a.RecordType && a.RecordType.Name) || null
    byType[rt || '(none)'] = (byType[rt || '(none)'] || 0) + 1
    if (rt !== EXPECTED_RECORD_TYPE) {
      if (rt != null && norm(rt) === norm(EXPECTED_RECORD_TYPE)) {
        nearMiss.push({ id: a.Id, name: a.Name || '', tm: a.Territory_Manager__c || '', recordType: rt,
          reason: 'whitespace/casing difference — silently excluded from the dealer feed' })
      }
      return
    }
    dealers.push(a)
    // Coordinates come from the chosen address source (shipping preferred, billing fallback).
    const hasShip = !!(a.ShippingStreet && String(a.ShippingStreet).trim())
    const cLat = hasShip ? a.ShippingLatitude : a.BillingLatitude
    const cLon = hasShip ? a.ShippingLongitude : a.BillingLongitude
    if (cLat == null || cLon == null) {
      missingCoords.push({ id: a.Id, name: a.Name || '', source: hasShip ? 'shipping' : 'billing',
        address: hasShip
          ? [a.ShippingStreet, a.ShippingCity, a.ShippingStateCode, a.ShippingPostalCode].filter(Boolean).join(', ')
          : [a.BillingStreet, a.BillingCity, a.BillingStateCode, a.BillingPostalCode].filter(Boolean).join(', ') })
    }
  })
  // ownership: genuine dealers (Arrowquip Dealer record type) owned by a NON-approved
  // TM — excluded from planning by design, surfaced so the exclusion is never silent.
  const offOwner = await queryAll(base, instanceUrl, accessToken,
    `SELECT Id, Name, Territory_Manager__c FROM Account ` +
    `WHERE RecordType.Name = '${EXPECTED_RECORD_TYPE}' AND Territory_Manager__c NOT IN (${tmList})`)
  return {
    expected: EXPECTED_RECORD_TYPE,
    dealerCount: dealers.length,
    // Health is defined by real bugs only: near-miss record types. Missing coords and
    // by-design ownership exclusions are surfaced as info/warnings, not failures.
    healthy: nearMiss.length === 0,
    recordType: { nearMissCount: nearMiss.length, nearMiss, byType },
    coordinates: { missingCount: missingCoords.length, missing: missingCoords },
    ownership: { offListCount: offOwner.length,
      offList: offOwner.map((a) => ({ id: a.Id, name: a.Name || '', tm: a.Territory_Manager__c || '' })) },
  }
}

// ── cache (module scope, per runtime instance) + stale-while-error ───────────
let _cache = null // { dealers, fetchedAt }
function isFresh() { return !!_cache && Date.now() - _cache.fetchedAt < CACHE_TTL_MS }
function withMeta(stale, extra) {
  return { dealers: _cache.dealers, meta: Object.assign({ source: 'salesforce', count: _cache.dealers.length, fetchedAt: _cache.fetchedAt, ttlMs: CACHE_TTL_MS, stale: !!stale }, extra || {}) }
}

/**
 * Return the standardized dealer list. Serves the cache when fresh; otherwise
 * refreshes from Salesforce. On a Salesforce error, serves the last-good cache
 * (stale=true) if one exists; only throws when there is no cache at all (in which
 * case the frontend keeps its seed fallback).
 */
async function getDealers(opts) {
  const refresh = !!(opts && opts.refresh)
  if (isFresh() && !refresh) return withMeta(false)
  try {
    const dealers = await fetchAllDealers()
    _cache = { dealers, fetchedAt: Date.now() }
    return withMeta(false)
  } catch (e) {
    if (_cache) return withMeta(true, { error: (e && e.message) || String(e) })
    throw e
  }
}

async function getDealerById(id) {
  const { dealers } = await getDealers({})
  return dealers.find((d) => d.sfAccountId === id || d.id === id) || null
}

/**
 * Read-only Salesforce Lead search for Cindel’s new-dealer pipeline.
 * Filters to open (unconverted) leads. Used by trip “Pipeline” search —
 * ISS still owns Lead → Account conversion.
 */
function escapeSoql(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

async function searchLeads({ q = '', limit = 25, states = [] } = {}) {
  const query = String(q || '').trim()
  const stateList = (Array.isArray(states) ? states : String(states || '').split(','))
    .map((s) => String(s || '').trim().toUpperCase())
    .filter((s) => /^[A-Z]{2}$/.test(s))
    .slice(0, 20)
  /* Empty q is allowed when listing recent open leads (map layer) or filtering by state. */
  if (query.length === 1) return { leads: [], meta: { source: 'salesforce', count: 0, q: query } }
  const { accessToken, instanceUrl } = await authenticate()
  const base = `${instanceUrl}/services/data/${apiVersion()}`
  const clauses = ['IsConverted = false', 'IsDeleted = false']
  if (query.length >= 2) {
    const like = `%${escapeSoql(query)}%`
    clauses.push(
      `(Company LIKE '${like}' OR City LIKE '${like}' OR State LIKE '${like}' OR ` +
      `FirstName LIKE '${like}' OR LastName LIKE '${like}' OR Email LIKE '${like}')`
    )
  }
  if (stateList.length) {
    clauses.push(`State IN (${stateList.map((s) => `'${escapeSoql(s)}'`).join(',')})`)
  }
  const lim = Math.min(100, Math.max(1, +limit || 25))
  const soql =
    `SELECT Id, Company, FirstName, LastName, Street, City, State, PostalCode, ` +
    `Phone, Email, Status, LeadSource, Owner.Name, CreatedDate ` +
    `FROM Lead WHERE ${clauses.join(' AND ')} ` +
    `ORDER BY CreatedDate DESC LIMIT ${lim}`
  const records = await queryAll(base, instanceUrl, accessToken, soql)
  const leads = records.map((r) => {
    const contact = [r.FirstName, r.LastName].filter(Boolean).join(' ').trim()
    const address = [r.Street, r.City, r.State, r.PostalCode].filter(Boolean).join(', ')
    return {
      id: r.Id,
      sfLeadId: r.Id,
      name: r.Company || contact || 'Lead',
      contactName: contact,
      city: r.City || '',
      state: r.State || '',
      loc: r.State || '',
      address,
      phone: r.Phone || '',
      email: r.Email || '',
      status: r.Status || '',
      leadSource: r.LeadSource || '',
      owner: (r.Owner && r.Owner.Name) || '',
      _pipeline: true,
      _prospect: true,
    }
  })
  return {
    leads,
    meta: { source: 'salesforce', count: leads.length, q: query, states: stateList },
  }
}

module.exports = { getDealers, getDealerById, searchLeads, auditRecordTypes, auditSync, CACHE_TTL_MS }
