// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: deep-brown; icon-glyph: sf:wand.and.stars;
// Variables used by Scriptable.
// icon-color: deep-blue; icon-glyph: plane;
//
// Widget METAR – station la plus proche de ta position (METAR uniquement)
// Source : aviationweather.gov (NOAA), aucune clé API nécessaire.
// Fonctionne en petit, moyen et grand widget.
// Paramètre du widget (optionnel) : un code OACI pour forcer un terrain, ex. "LFPM".
// Sans paramètre : METAR le plus proche. Lancé depuis l'app : aperçu du widget / vider le cache.

const REFRESH_MIN = 5   // iOS décide en dernier ressort (souvent 5 à 15 min)
const LIST_N = 3        // nombre de stations affichées autour d'un terrain sans METAR

const HEX = { VFR: "#2ecc71", MVFR: "#3498db", IFR: "#e74c3c", LIFR: "#c039d6", "?": "#8e8e93" }
// La nuit : mêmes couleurs assombries (60 % de la couleur, 40 % de #15181d)
const HEX_NIGHT = Object.fromEntries(Object.entries(HEX).map(([k, v]) => [k,
  "#" + [1, 3, 5].map((i, n) => Math.round(parseInt(v.slice(i, i + 2), 16) * 0.6 + [21, 24, 29][n] * 0.4).toString(16).padStart(2, "0")).join("")]))
const CAT_RANK = { "?": -1, VFR: 0, MVFR: 1, IFR: 2, LIFR: 3 }
const BG = Color.dynamic(new Color("#f4f6f9"), new Color("#15181d"))
const FG = Color.dynamic(new Color("#111111"), new Color("#f2f2f2"))
const SUB = Color.dynamic(new Color("#5c6370"), new Color("#9aa0a8"))
const EMPTY = Color.dynamic(new Color("#dfe3e8"), new Color("#2a2f37"))

const fm = FileManager.local()
const dir = fm.documentsDirectory()
const P = name => fm.joinPath(dir, name)

// ---------- Réseau / position ----------
let LOC_STATE = "?"   // "ok" : position fraîche, "saved" : dernière position connue, "none" : aucune
let LOC_ERR = ""
async function getLocation() {
  try {
    Location.setAccuracyToThreeKilometers()
    const loc = await Location.current()
    try { fm.writeString(P("metar_last_location.json"), JSON.stringify(loc)) } catch (e) {}
    LOC_STATE = "ok"
    return loc
  } catch (e) {
    LOC_ERR = String((e && e.message) || e)
    if (fm.fileExists(P("metar_last_location.json"))) { LOC_STATE = "saved"; return JSON.parse(fm.readString(P("metar_last_location.json"))) }
    LOC_STATE = "none"
    throw new Error("Position indisponible")
  }
}
// Raison affichée quand les données viennent du cache
function failReason(e) {
  const msg = String((e && e.message) || e).slice(0, 70)
  return { reason: LOC_STATE === "none" ? "position" : "réseau", err: LOC_STATE === "none" ? (LOC_ERR || msg).slice(0, 70) : msg }
}
const staleLabel = d => d.reason === "position" ? "position indisponible" : d.reason === "réseau" ? "réseau / NOAA indisponible" : "hors ligne"

function distKm(lat1, lon1, lat2, lon2) {
  const R = 6371, r = Math.PI / 180
  const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(a))
}

// La NOAA répond « 204 sans contenu » (corps vide) quand aucune station ne correspond :
// ce n'est pas une erreur réseau, on renvoie simplement une liste vide.
async function loadJSON(url) {
  const req = new Request(url)
  req.timeoutInterval = 20
  const body = await req.loadString()
  const code = req.response && req.response.statusCode
  if (code >= 400) throw new Error("HTTP " + code)
  if (!body || !body.trim()) return []
  try {
    const data = JSON.parse(body)
    return Array.isArray(data) ? data : []
  } catch (e) {
    throw new Error("Réponse NOAA illisible")
  }
}

// N stations les plus proches (dernier bulletin de chacune), triées par distance.
// La NOAA cherche dans un rectangle : on ne valide que les stations situées dans le plus grand cercle
// qui y tient, sinon une station placée dans un coin pourrait passer devant une plus proche, hors du rectangle.
async function nearest(kind, loc, n) {
  const rawKey = kind === "metar" ? "rawOb" : "rawTAF"
  const extra = kind === "metar" ? "&hours=3" : ""
  for (const d of [0.5, 1, 2, 4]) {
    const bbox = [loc.latitude - d, loc.longitude - d * 1.5, loc.latitude + d, loc.longitude + d * 1.5]
      .map(x => x.toFixed(3)).join(",")
    const data = await loadJSON(`https://aviationweather.gov/api/data/${kind}?bbox=${bbox}&format=json${extra}`)
    const valid = data.filter(x => typeof x.lat === "number" && typeof x.lon === "number" && x[rawKey])
    if (!valid.length) continue

    const byStation = {}
    for (const x of valid) {
      const t = kind === "metar" ? (x.obsTime || 0) : Date.parse(x.issueTime || 0) || 0
      x._t = t
      if (!byStation[x.icaoId] || t > byStation[x.icaoId]._t) byStation[x.icaoId] = x
    }
    const list = Object.values(byStation)
    list.forEach(x => x._d = distKm(loc.latitude, loc.longitude, x.lat, x.lon))
    list.sort((a, b) => a._d - b._d)
    if (d === 4) return list.slice(0, n)
    const r = Math.PI / 180
    const radius = 6371 * Math.min(d * r, Math.asin(Math.cos(loc.latitude * r) * Math.sin(d * 1.5 * r)))
    const inside = list.filter(x => x._d <= radius)
    if (inside.length >= n) return inside.slice(0, n)
  }
  return []
}

// ---------- Fichier des terrains français ----------
// Coordonnées et pistes (caps vrais), refait par GitHub le 1er et le 16 du mois.
// Copie gardée sur l'appareil pour le hors ligne, retéléchargée quand elle a plus de 7 jours.
const TERRAINS_URL = "https://raw.githubusercontent.com/Nehiios/widgets-metar/main/terrains.json"
const TERRAINS_V = 5 // 5 : avec les seuils décalés, les LDA et la date d'édition du SIA ; une copie plus ancienne est retéléchargée
let terrainsPromise = null
const getTerrains = () => terrainsPromise || (terrainsPromise = loadTerrains())
async function loadTerrains() {
  const path = P("terrains_fr.json")
  let saved = null
  try { if (fm.fileExists(path)) saved = JSON.parse(fm.readString(path)) } catch (e) {}
  if (saved && saved.v === TERRAINS_V && Date.now() - saved.recu < 7 * 86400000) return saved.terrains
  try {
    const req = new Request(TERRAINS_URL)
    req.timeoutInterval = 8
    const { maj, sia, terrains } = await req.loadJSON()
    if (!terrains || !Object.keys(terrains).length) throw new Error("Fichier des terrains illisible")
    try { fm.writeString(path, JSON.stringify({ v: TERRAINS_V, recu: Date.now(), maj, sia, terrains })) } catch (e) {}
    return terrains
  } catch (e) {
    return saved ? saved.terrains : {} // sans fichier : on passe par la base NOAA
  }
}

// Pistes saisies à la main : prioritaires sur le fichier des terrains et la base NOAA
// Format : "QFU1/QFU2", plusieurs pistes séparées par une virgule, ex. "05L/23R, 05R/23L"
const RUNWAYS_MANUAL = {
}

function parseRunwayIds(list) {
  const ends = []
  for (const id of list) {
    if (/^H/i.test(id)) continue // hélistations
    for (const part of id.split("/")) {
      const num = parseInt(part)
      if (!isNaN(num) && num >= 1 && num <= 36) ends.push({ name: part.trim(), hdg: num * 10 })
    }
  }
  return ends
}

// Pistes d'un terrain (mises en cache : ça ne change quasiment jamais)
async function getRunways(icao) {
  if (RUNWAYS_MANUAL[icao]) return parseRunwayIds(RUNWAYS_MANUAL[icao].split(",").map(s => s.trim()))
  const terrain = (await getTerrains())[icao]
  if (terrain && terrain.pistes.length) return terrain.pistes.map(([name, hdg, x, y, len, srf]) => ({ name, hdg, x, y, len, srf }))

  const path = P("runways_cache_v2.json")
  let cache = {}
  try { if (fm.fileExists(path)) cache = JSON.parse(fm.readString(path)) } catch (e) {}
  if (cache[icao] && cache[icao].length) return cache[icao]
  try {
    const req = new Request(`https://aviationweather.gov/api/data/airport?ids=${icao}&format=json`)
    req.timeoutInterval = 20
    const data = await req.loadJSON()
    // la réponse peut être un tableau, un objet seul ou du GeoJSON
    const ap = Array.isArray(data) ? data[0]
      : data && data.features ? (data.features[0] || {}).properties
      : data
    const rwys = (ap && ap.runways) || []
    const ends = parseRunwayIds(rwys.map(r => String(typeof r === "string" ? r : r.id || "")))
    if (ends.length) {
      cache[icao] = ends
      try { fm.writeString(path, JSON.stringify(cache)) } catch (e) {}
    }
    return ends
  } catch (e) {
    return []
  }
}

const FIXED = (args.widgetParameter || "").trim().toUpperCase()

// Coordonnées saisies à la main (degrés décimaux) : prioritaires sur le fichier des terrains et la base NOAA.
// Pour ajouter un terrain : une ligne  ICAO: [latitude, longitude],
const COORDS_MANUAL = {
  LFTF: [43.2475, 6.1272], // Cuers-Pierrefeu (VAC : 43°14'51"N 006°07'38"E)
}

// Coordonnées d'un terrain à partir de son code
async function getAirportPos(icao) {
  if (COORDS_MANUAL[icao]) return { latitude: COORDS_MANUAL[icao][0], longitude: COORDS_MANUAL[icao][1] }
  const terrain = (await getTerrains())[icao]
  if (terrain) return { latitude: terrain.lat, longitude: terrain.lon }
  try {
    const req = new Request(`https://aviationweather.gov/api/data/airport?ids=${icao}&format=json`)
    req.timeoutInterval = 20
    const data = await req.loadJSON()
    const ap = Array.isArray(data) ? data[0] : data && data.features ? data.features[0] : data
    if (!ap) return null
    if (typeof ap.lat === "number" && typeof ap.lon === "number") return { latitude: ap.lat, longitude: ap.lon }
    const c = ap.geometry && ap.geometry.coordinates
    if (c) return { latitude: c[1], longitude: c[0] }
    const pr = ap.properties
    if (pr && typeof pr.lat === "number") return { latitude: pr.lat, longitude: pr.lon }
  } catch (e) {}
  return null
}

// Gisement du terrain demandé vers une station, en 8 points
function cardinal(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dl = (lon2 - lon1) * r
  const y = Math.sin(dl) * Math.cos(lat2 * r)
  const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos(dl)
  const b = (Math.atan2(y, x) / r + 360) % 360
  return ["N", "NE", "E", "SE", "S", "SO", "O", "NO"][Math.round(b / 45) % 8]
}
// « 38 km SO de LFTF » ; remplace la distance depuis l'utilisateur pour ces stations
function tagRelative(list, ref) {
  for (const x of list) {
    x._rel = `${Math.round(x._d)} km ${cardinal(ref.latitude, ref.longitude, x.lat, x.lon)} de ${ref.icao}`
    x._d = null
  }
  return list
}

// METAR d'un terrain précis (dernières 24 h : certains terrains publient peu)
async function exactIcao(icao, loc) {
  let data = []
  try { data = await loadJSON(`https://aviationweather.gov/api/data/metar?ids=${icao}&format=json&hours=24`) } catch (e) {
    if (!/^HTTP 40[04]$/.test(e.message)) throw e // 400 / 404 : code inconnu de la NOAA ; le reste est une vraie panne
  }
  const valid = data.filter(x => x.icaoId === icao && x.rawOb)
  if (!valid.length) return null
  valid.sort((a, b) => (b.obsTime || 0) - (a.obsTime || 0))
  const x = valid[0]
  x._d = loc ? distKm(loc.latitude, loc.longitude, x.lat, x.lon) : null
  return x
}

// Terrain demandé en paramètre : son METAR, complété ou remplacé par les stations voisines
async function getFixed(icao, loc) {
  const m = await exactIcao(icao, loc)
  if (m) {
    // METAR de plus de 3 h : la page ajoute la station la plus proche (le widget garde le terrain demandé)
    if (ageMin(m) > 180 && !config.runsInWidget) {
      const ref = { latitude: m.lat, longitude: m.lon, icao }
      let near = []
      try { near = tagRelative(await nearest("metar", ref, 1), ref) } catch (e) {}
      return { metars: [m, ...near], h1: `METAR ${icao}` + (near.length ? " + station la plus proche" : ""),
        notes: [`Le dernier METAR de ${icao} a plus de 3 h : terrain peut-être fermé.`] }
    }
    return { metars: [m] }
  }
  const pos = await getAirportPos(icao)
  if (!pos) return { metars: [], err: `${icao} : aucun METAR et coordonnées inconnues. Ajoute le terrain dans COORDS_MANUAL en haut du script.` }
  const ref = { ...pos, icao }
  const metars = tagRelative(await nearest("metar", ref, LIST_N), ref)
  if (!metars.length) return { metars, err: `Aucun METAR pour ${icao} ni autour` }
  return { metars, h1: `METAR autour de ${icao}`, notes: [`${icao} n'a aucun METAR sur les dernières 24 h : stations les plus proches.`] }
}

async function getData() {
  const cache = P(FIXED ? `metar_proche_${FIXED}.json` : "metar_proche_nearest.json")
  try {
    let loc = null
    if (FIXED) { try { loc = await getLocation() } catch (e) {} }
    else loc = await getLocation()
    const res = FIXED ? await getFixed(FIXED, loc) : { metars: await nearest("metar", loc, 1) }
    // La NOAA a répondu, mais rien à afficher : ce n'est pas une panne réseau
    if (!res.metars.length) return { tafs: [], stale: false, err: "Aucun METAR à proximité", ...res }
    await Promise.all(res.metars.map(async m => { m._rwys = await getRunways(m.icaoId) }))
    const data = { ...res, tafs: [], ts: Date.now() }
    try { fm.writeString(cache, JSON.stringify(data)) } catch (e) {}
    return { ...data, stale: false }
  } catch (e) {
    // Avec un terrain en paramètre, la position n'est pas nécessaire : l'échec vient du réseau
    const f = FIXED ? { reason: "réseau", err: String((e && e.message) || e).slice(0, 70) } : failReason(e)
    if (fm.fileExists(cache)) return { ...JSON.parse(fm.readString(cache)), stale: true, ...f }
    return { metars: [], tafs: [], stale: true, ...f }
  }
}

// ---------- Décodage METAR ----------
function ceilingFt(x) {
  const bases = (x.clouds || []).filter(c => ["BKN", "OVC", "OVX", "VV"].includes(c.cover))
    .map(c => c.base).filter(b => typeof b === "number")
  if (x.vertVis) bases.push(x.vertVis * 100)
  return bases.length ? Math.min(...bases) : null
}
function visSM(x) {
  if (x.visib === undefined || x.visib === null) return null
  const v = parseFloat(String(x.visib).replace("+", ""))
  return isNaN(v) ? null : v
}
function catFrom(c, v) {
  if (c === null && v === null) return "?"
  const cc = c === null ? 99999 : c, vv = v === null ? 99 : v
  if (cc < 500 || vv < 1) return "LIFR"
  if (cc < 1000 || vv < 3) return "IFR"
  if (cc <= 3000 || vv <= 5) return "MVFR"
  return "VFR"
}
function flightCat(m) { return m.fltCat || catFrom(ceilingFt(m), visSM(m)) }

function windText(m) {
  if (m.wspd === 0) return "Calme"
  if (typeof m.wspd !== "number") return "Non mesuré" // « /////KT »
  const d = m.wdir === "VRB" ? "VRB" : typeof m.wdir === "number" ? String(m.wdir).padStart(3, "0") + "°" : "Dir. ?"
  return `${d} ${m.wspd} kt` + (m.wgst ? ` G${m.wgst}` : "")
}
function visText(m) {
  if (String(m.visib).includes("+") || (m.rawOb || "").includes("CAVOK")) return "≥ 10 km"
  const v = visSM(m)
  if (v === null) return "–"
  const k = v * 1.609
  return k >= 10 ? "≥ 10 km" : `${k.toFixed(1)} km`
}
// « ////// » : la station ne mesure pas les nuages, on ne peut donc pas conclure « pas de plafond »
// (idem avec « //////CB », « //////TCU » et « VV/// », ciel invisible sans visibilité verticale mesurée)
const obsPart = m => (m.rawOb || "").split(/\s(?:TEMPO|BECMG|RMK)\b/)[0] // sans la tendance ni les remarques
function skyHidden(m) { return ceilingFt(m) === null && /\sVV\/{3}(\s|$)/.test(obsPart(m)) }
function noCloudData(m) {
  if (skyHidden(m)) return true
  return !(m.clouds || []).some(c => c.cover && c.cover[0] !== "/") && !m.vertVis && /\s\/{6}(CB|TCU|\/{3})?(\s|$)/.test(obsPart(m))
}
function cloudText(m) {
  if (skyHidden(m)) return "Ciel invisible"
  if (noCloudData(m)) {
    const conv = /\s\/{6}(CB|TCU)(\s|$)/.exec(obsPart(m))
    return "Nuages non mesurés" + (conv ? " · " + conv[1] : "")
  }
  if ((m.rawOb || "").includes("CAVOK")) return "CAVOK"
  const cl = m.clouds || []
  if (!cl.length) return "Pas de nuage"
  return cl.slice(0, 3).map(c => c.base ? `${c.cover} ${c.base}` : c.cover).join(" · ")
}
function ceilText(m) {
  const c = ceilingFt(m)
  return c === null ? "pas de plafond" : `plafond ${c} ft`
}
function ageMin(m) {
  const t = m.obsTime ? m.obsTime * 1000 : Date.parse(m.reportTime)
  return Math.round((Date.now() - t) / 60000)
}
function fmtAge(min) {
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60), mm = min % 60
  return mm ? `${h} h ${String(mm).padStart(2, "0")}` : `${h} h`
}
function ageHTML(m) {
  const a = ageMin(m), t = "il y a " + fmtAge(a)
  return a > 75 ? `<b style="color:#e67e22">${t}</b>` : t
}
function ageMin(m) {
  const t = m.obsTime ? m.obsTime * 1000 : Date.parse(m.reportTime)
  return Math.round((Date.now() - t) / 60000)
}
function zulu(d) {
  return String(d.getUTCHours()).padStart(2, "0") + String(d.getUTCMinutes()).padStart(2, "0") + "Z"
}
function obsTimeLocal(m) {
  const t = m.obsTime ? new Date(m.obsTime * 1000) : new Date(m.reportTime)
  const df = new DateFormatter()
  df.dateFormat = "HH:mm"
  return `${zulu(t)} (${df.string(t)} loc.)`
}
function shortName(x) { return (x.name || "").split(",")[0] }
// Altitude du terrain (l'API la donne en mètres) affichée en pieds
function elevFt(x) { return typeof x.elev === "number" ? Math.round(x.elev * 3.28084) + " ft" : "" }
function nameElev(x) { return [shortName(x), elevFt(x)].filter(Boolean).join(" · ") }

// ---------- Vent de face / travers ----------
// Choisit l'extrémité de piste la plus favorable (face ≥ 0, travers minimal)
function crosswind(m) {
  const ends = m._rwys || []
  if (!ends.length) return null
  if (m.wspd === 0) return { calm: true }
  if (typeof m.wspd !== "number") return null                        // vent non mesuré : aucun calcul
  if (m.wdir !== "VRB" && typeof m.wdir !== "number") return null    // direction non mesurée
  if (m.wdir === "VRB") return { vrb: true, spd: m.wspd, gst: m.wgst }
  const r = Math.PI / 180
  const opts = ends.map(e => {
    const a = (m.wdir - e.hdg) * r
    return {
      rwy: e.name,
      head: m.wspd * Math.cos(a),
      cross: m.wspd * Math.sin(a),          // > 0 : vent venant de la droite
      gcross: m.wgst ? m.wgst * Math.abs(Math.sin(a)) : null,
    }
  })
  opts.sort((a, b) => (b.head >= 0) - (a.head >= 0) || Math.abs(a.cross) - Math.abs(b.cross) || b.head - a.head)
  return opts[0]
}

function xwindText(m, short = false) {
  const x = crosswind(m)
  if (!x) return null
  if (x.calm) return "🛬 Vent calme"
  if (x.vrb) return `🛬 Vent variable ${x.spd} kt${x.gst ? " G" + x.gst : ""}`
  const head = Math.round(x.head), cross = Math.round(Math.abs(x.cross))
  const side = cross === 0 ? "" : x.cross > 0 ? " droite" : " gauche"
  const g = x.gcross ? ` · raf. ${Math.round(x.gcross)}` : ""
  const hw = head >= 0 ? `face ${head}` : `arrière ${-head}`
  return short
    ? `🛬 ${x.rwy} · ${hw} · trav. ${cross} kt${g}`
    : `🛬 Piste ${x.rwy} · ${hw} kt · travers ${cross} kt${side ? " de" + side : ""}${g ? g + " kt" : ""}`
}

// Vent annoncé par la tendance en fin de METAR (« TEMPO 32020G30KT », « BECMG … ») : valable 2 h après l'observation,
// ou selon FM / TL / AT. Les tendances sans vent ou déjà terminées sont ignorées.
function windTrends(m) {
  const raw = (m.rawOb || "").split(/\sRMK\b/)[0], out = []
  if (!m.obsTime) return out
  const at = hhmm => { // heure UTC, à partir de l'observation
    let t = Math.floor(m.obsTime / 86400) * 86400 + parseInt(hhmm.slice(0, 2)) * 3600 + parseInt(hhmm.slice(2)) * 60
    return t < m.obsTime - 3600 ? t + 86400 : t
  }
  for (const g of raw.split(/\s(?=(?:TEMPO|BECMG)\b)/).slice(1)) {
    const w = /\s(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?KT\b/.exec(g)
    if (!w) continue
    const h = k => { const r = new RegExp(`\\s${k}(\\d{4})\\b`).exec(g); return r ? at(r[1]) : null }
    const from = h("FM") || h("AT") || m.obsTime, to = h("TL") || m.obsTime + 7200
    if (to * 1000 > Date.now()) out.push({ type: g.slice(0, 5), from: Math.min(from, to), to, wdir: w[1] === "VRB" ? "VRB" : parseInt(w[1]), wspd: parseInt(w[2]), wgst: w[3] ? parseInt(w[3]) : null })
  }
  return out
}
// Mention courte pour le widget : « TEMPO 320° 20G30 » (la plus forte s'il y en a plusieurs)
function trendShort(m) {
  const x = windTrends(m).sort((a, b) => (b.wgst || b.wspd) - (a.wgst || a.wspd))[0]
  if (!x) return ""
  return `${x.type} ${x.wspd === 0 ? "calme" : `${x.wdir === "VRB" ? "VRB" : String(x.wdir).padStart(3, "0") + "°"} ${x.wspd}${x.wgst ? "G" + x.wgst : ""}`}`
}
// Mention complète pour la page : vent, fin de validité et effet sur la piste
function trendHTML(m) {
  return windTrends(m).map(x => {
    const xw = xwindText({ ...m, wdir: x.wdir, wspd: x.wspd, wgst: x.wgst }), hz = t => zulu(new Date(t * 1000))
    return `<div class="tr"><b>${x.type} ${esc(windText(x))}</b> ${x.from > m.obsTime ? `de ${hz(x.from)} à` : x.type === "BECMG" ? "d'ici" : "jusqu'à"} ${hz(x.to)}${xw && x.wspd && x.wdir !== "VRB" ? "<br>" + esc(xw.replace("🛬 ", "")) : ""}</div>`
  }).join("")
}

// ---------- Jour aéronautique / brouillard ----------
// Lever et coucher du soleil (algorithme standard, précision ~1 min) pour le jour UTC de `date`
function sunTimes(date, lat, lon) {
  const r = Math.PI / 180
  const n = Math.floor(date.getTime() / 86400000) + 2440588 - 2451545 // midi du jour UTC de `date`, quelle que soit l'heure
  const Js = n - lon / 360
  const M = (357.5291 + 0.98560028 * Js) % 360
  const C = 1.9148 * Math.sin(M * r) + 0.02 * Math.sin(2 * M * r) + 0.0003 * Math.sin(3 * M * r)
  const lam = (M + C + 180 + 102.9372) % 360
  const Jt = 2451545.0 + Js + 0.0053 * Math.sin(M * r) - 0.0069 * Math.sin(2 * lam * r)
  const dec = Math.asin(Math.sin(lam * r) * Math.sin(23.4397 * r))
  const cosW = (Math.sin(-0.833 * r) - Math.sin(lat * r) * Math.sin(dec)) / (Math.cos(lat * r) * Math.cos(dec))
  if (cosW < -1 || cosW > 1) return null // soleil de minuit / nuit polaire
  const w0 = Math.acos(cosW) / r
  const toDate = J => new Date((J - 2440587.5) * 86400000)
  return { rise: toDate(Jt - w0 / 360), set: toDate(Jt + w0 / 360) }
}

// Jour aéronautique (France) : lever − 30 min → coucher + 30 min
function aeroDay(lat, lon) {
  const now = new Date()
  const today = sunTimes(now, lat, lon)
  if (!today) return null
  const start = new Date(today.rise.getTime() - 30 * 60000)
  const end = new Date(today.set.getTime() + 30 * 60000)
  if (now < start) return { kind: "start", time: start }
  if (now < end) return { kind: "end", time: end }
  const tmr = sunTimes(new Date(now.getTime() + 86400000), lat, lon)
  return tmr ? { kind: "start", time: new Date(tmr.rise.getTime() - 30 * 60000) } : null
}

// Plages de nuit (hors jour aéronautique) entre deux instants, en secondes epoch
function nightRanges(lat, lon, from, to) {
  if (typeof lat !== "number" || typeof lon !== "number") return []
  const days = []
  for (let k = -1; k <= 2; k++) {
    const d = new Date((Math.floor(from / 86400) + k) * 86400000 + 43200000) // midi UTC
    const st = sunTimes(d, lat, lon)
    if (st) days.push([st.rise.getTime() / 1000 - 1800, st.set.getTime() / 1000 + 1800])
  }
  days.sort((a, b) => a[0] - b[0])
  const out = []
  let cur = from
  for (const [a, b] of days) {
    if (b <= cur) continue
    if (a > cur) out.push([cur, Math.min(a, to)])
    cur = Math.max(cur, b)
    if (cur >= to) break
  }
  if (cur < to) out.push([cur, to])
  return out.filter(r => r[1] > r[0])
}
const inRanges = (ranges, ts) => ranges.some(([a, b]) => ts >= a && ts < b)

// « 🌇 17h24 » (fin du jour aéronautique) ou « 🌅 08h00 » (début du suivant)
function aeroText(x) {
  if (typeof x.lat !== "number" || typeof x.lon !== "number") return ""
  const a = aeroDay(x.lat, x.lon)
  if (!a) return ""
  const df = new DateFormatter()
  df.dateFormat = "HH'h'mm"
  return `${a.kind === "end" ? "🌇" : "🌅"} ${df.string(a.time)}`
}

// Alerte brouillard dans le détail METAR : seulement si l'écart est de 2 °C ou moins
function fogTag(m) {
  if (typeof m.temp !== "number" || typeof m.dewp !== "number") return ""
  const spread = Math.round(m.temp - m.dewp)
  return spread <= 2 ? ` · <b style="color:#e67e22">🌫 écart ${spread}°</b>` : ""
}

function cornerInfo(m) {
  // Alerte brouillard : écart température / point de rosée ≤ 2 °C
  if (typeof m.temp === "number" && typeof m.dewp === "number") {
    const spread = Math.round(m.temp - m.dewp)
    if (spread <= 2) return { text: `🌫 écart ${spread}°`, color: new Color("#e67e22") }
  }
  if (typeof m.lat !== "number" || typeof m.lon !== "number") return null
  const a = aeroDay(m.lat, m.lon)
  if (!a) return null
  const df = new DateFormatter()
  df.dateFormat = "HH'h'mm"
  return { text: `${a.kind === "end" ? "🌇" : "🌅"} ${df.string(a.time)}`, color: SUB }
}

// ---------- Widget ----------
function txt(stack, s, size, color, style = "regular") {
  const t = stack.addText(s)
  t.font = style === "bold" ? Font.boldSystemFont(size)
    : style === "semibold" ? Font.semiboldSystemFont(size)
    : style === "mono" ? Font.regularMonospacedSystemFont(size)
    : Font.systemFont(size)
  t.textColor = color
  return t
}
function badge(stack, label, { bg, fg }) {
  const b = stack.addStack()
  b.backgroundColor = new Color(bg)
  b.cornerRadius = 5
  b.setPadding(2, 6, 2, 6)
  txt(b, label, 10, new Color(fg), "bold")
}

function buildWidget(d) {
  const fam = config.widgetFamily || "medium"
  const w = new ListWidget()
  w.backgroundColor = BG
  w.setPadding(12, 14, 10, 14)
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MIN * 60 * 1000)

  const m = d.metars[0]
  if (!m) {
    txt(w, "METAR", 16, FG, "bold")
    txt(w, d.reason === "position" ? "Position indisponible" : d.reason === "réseau" ? "Réseau / NOAA indisponible" : "Données indisponibles", 12, SUB)
    if (d.err) txt(w, d.err, 8, SUB)
    return w
  }

  const cat = flightCat(m)
  const age = ageMin(m)

  // En-tête : OACI + catégorie + âge
  const head = w.addStack()
  head.centerAlignContent()
  txt(head, m.icaoId, fam === "small" ? 18 : 20, FG, "bold")
  head.addSpacer(6)
  badge(head, cat, badgeColors(m, cat))
  head.addSpacer(8)
  // « il y a … » mis à jour en direct par iOS, sans relancer le script
  const ageColor = d.stale || age > 75 ? new Color("#e67e22") : SUB
  txt(head, "il y a ", 11, ageColor)
  const obsDate = m.obsTime ? new Date(m.obsTime * 1000) : new Date(m.reportTime)
  const live = head.addDate(obsDate) // occupe l'espace libre, texte aligné à gauche
  live.applyRelativeStyle()
  live.font = Font.systemFont(11)
  live.textColor = ageColor
  live.lineLimit = 1
  live.minimumScaleFactor = 0.7

  // En haut à droite : alerte brouillard si besoin, sinon jour aéronautique
  if (fam !== "small") {
    const corner = cornerInfo(m)
    if (corner) txt(head, corner.text, 11, corner.color, "semibold")
  }

  const info = [m._rel ? `📍 ${m._rel}` : (m._d !== null && m._d !== undefined ? `📍 ${Math.round(m._d)} km` : ""), fam === "small" ? elevFt(m) : nameElev(m), d.stale ? "⚠️ " + staleLabel(d) : ""]
    .filter(Boolean).join(" · ")
  txt(w, info, 11, SUB).lineLimit = 1

  w.addSpacer(fam === "small" ? 4 : 6)

  const tdp = (m.temp !== undefined && m.dewp !== undefined) ? `${m.temp}° / ${m.dewp}°` : "–"
  const qnh = m.altim ? `Q${Math.round(m.altim)}` : "–"
  const xw = xwindText(m, true)

  if (fam === "small") {
    txt(w, `🌬 ${windText(m)}`, 12, FG, "semibold")
    if (xw) txt(w, xw.replace("🛬 ", ""), 10, SUB).lineLimit = 1
    txt(w, `👁 ${visText(m)}`, 12, FG)
    txt(w, `🌡 ${tdp}  ${qnh}`, 12, FG)
    w.addSpacer()
    txt(w, obsTimeLocal(m), 9, SUB)
    return w
  }

  const row1 = w.addStack()
  row1.centerAlignContent()
  txt(row1, `🌬 ${windText(m)}`, 13, FG, "semibold").lineLimit = 1
  const trend = trendShort(m) // « TEMPO 320° 20G30 », seulement si le METAR annonce un changement de vent
  if (trend) {
    row1.addSpacer(8)
    const tt = txt(row1, trend, 11, Color.dynamic(new Color("#d35400"), new Color("#ff9d4d")), "semibold")
    tt.lineLimit = 1
    tt.minimumScaleFactor = 0.7
  }
  row1.addSpacer()
  txt(row1, `👁 ${visText(m)}`, 13, FG)
  const row2 = w.addStack()
  txt(row2, `🌡 ${tdp}`, 13, FG)
  row2.addSpacer()
  txt(row2, qnh, 13, FG, "semibold")
  const row3 = w.addStack()
  if (xw) { txt(row3, xw, 12, FG).lineLimit = 1; row3.addSpacer(8) }
  row3.addSpacer()
  txt(row3, `☁️ ${cloudText(m)}`, 11, SUB).lineLimit = 1

  w.addSpacer(5)
  const raw = txt(w, m.rawOb || "", fam === "large" ? 13 : 10, FG, "mono")
  raw.minimumScaleFactor = 0.6
  raw.lineLimit = fam === "large" ? 6 : 2

  w.addSpacer()
  const foot = w.addStack()
  txt(foot, `Obs. ${obsTimeLocal(m)}`, 9, SUB)
  return w
}

// ---------- Vue détaillée (dans l'app) ----------
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]))

// Couleurs du badge de catégorie, accordées à la frise TAF : claires de jour (texte noir), foncées de nuit (texte blanc).
// Comme pour la première case de la frise, c'est le milieu de l'heure en cours qui décide.
function badgeColors(x, cat) {
  const mid = Math.floor(Date.now() / 3600000) * 3600 + 1800
  const night = nightRanges(x.lat, x.lon, mid, mid + 1).length > 0
  return { bg: (night ? HEX_NIGHT : HEX)[cat] || HEX["?"], fg: night ? "#ffffff" : "#000000" }
}
// Plan des pistes à leur vraie place (nord en haut), quand le fichier des terrains donne la position
// d'au moins deux pistes. La piste retenue est en foncé, les autres en clair ; sans piste retenue
// (best absent), toutes au même niveau. Sinon : null.
function rwyPlan(m, best) {
  const pos = m._rwys.filter(e => typeof e.x === "number")   // les deux extrémités d'une piste se suivent
  if (pos.length < 4 || (best && !pos.some(e => e.name === best))) return null
  const xs = pos.map(e => e.x), ys = pos.map(e => e.y)
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const k = 23 / Math.max(...pos.map(e => Math.hypot(e.x - cx, e.y - cy)))
  const pts = pos.map(e => ({ name: e.name, x: (e.x - cx) * k, y: (cy - e.y) * k }))
  const pairs = []
  for (let i = 0; i < pts.length; i += 2) pairs.push([pts[i], pts[i + 1]])
  const isBest = p => !!best && p.some(e => e.name === best)
  pairs.sort((p, q) => isBest(p) - isBest(q))                // la piste retenue passe au-dessus
  const seg = ([a, b], w, c, extra = "") => `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${c}" stroke-width="${w}"${extra}/>`
  const strips = pairs.map(p => isBest(p)
    ? seg(p, 8, "var(--card)") + seg(p, 6, "var(--rwy)") + seg(p, 0.9, "#fff", ' stroke-dasharray="3 2.5"')
    : seg(p, 5, "var(--card)") + seg(p, 3.5, best ? "var(--rwy2)" : "var(--rwy)")).join("")

  // Numéros au bout des pistes, ou à côté du bout si la place est prise (autre piste, numéro, flèche).
  // Sans place libre, celui d'une piste non retenue est omis.
  const wa = m.wdir * Math.PI / 180
  const boxes = best ? [{ x: 43 * Math.sin(wa), y: -43 * Math.cos(wa), w: 4, h: 4 }] : []
  const dots = pairs.flatMap(([a, b]) => Array.from({ length: 41 }, (_, i) => ({ a, x: a.x + (b.x - a.x) * i / 40, y: a.y + (b.y - a.y) * i / 40 })))
  const free = (b, own) => !boxes.some(q => Math.abs(q.x - b.x) < q.w + b.w + 1 && Math.abs(q.y - b.y) < q.h + b.h + 1)
    && !dots.some(q => q.a !== own && Math.abs(q.x - b.x) < b.w + 1.5 && Math.abs(q.y - b.y) < b.h + 1.5)
  const labels = pairs.slice().reverse().map(p => p.map((e, i) => {
    const o = p[1 - i], on = isBest(p), d = Math.hypot(e.x - o.x, e.y - o.y) || 1
    const ux = (e.x - o.x) / d, uy = (e.y - o.y) / d
    const fs = on ? 9 : 7.5, w = e.name.length * fs * 0.31, h = fs * 0.38
    const spot = (vx, vy, back, off) => {
      const gap = off + Math.min(w / (Math.abs(vx) || 1e-6), h / (Math.abs(vy) || 1e-6))
      return { x: e.x - ux * back + vx * gap, y: e.y - uy * back + vy * gap, w, h }
    }
    const spots = [spot(ux, uy, 0, 2), spot(-uy, ux, 4, 4), spot(uy, -ux, 4, 4)]
    const b = spots.find((s, n) => free(s, n ? null : p[0])) || (on ? spots[0] : null)
    if (!b) return ""
    boxes.push(b)
    return `<text x="${b.x.toFixed(1)}" y="${(b.y + h).toFixed(1)}" text-anchor="middle" font-size="${fs}" font-weight="${e.name === best ? 800 : 600}" fill="var(${e.name === best ? "--fg" : "--sub"})" stroke="var(--card)" stroke-width="2" paint-order="stroke">${e.name}</text>`
  }).join("")).join("")
  return strips + labels
}

// Secteur de variation du vent (« 180V240 »), dans le sens horaire. Sinon : null.
function windSector(m) {
  const s = /\s(\d{3})V(\d{3})(?=\s|$)/.exec(obsPart(m))
  return s ? { from: +s[1], to: +s[2], txt: `${s[1]}V${s[2]}` } : null
}

// Dessin des pistes, nord en haut. La flèche montre d'où vient le vent, plus grande quand il est plus fort ;
// l'arc orange montre le secteur de variation (cercle entier en pointillés si VRB). Force et secteur sous le dessin.
function rwySVG(m) {
  const ends = m._rwys || []
  if (!ends.length) return ""
  const x = crosswind(m) || {}                              // vide : vent non mesuré
  const dir = x.rwy ? m.wdir : null, sector = x.rwy ? windSector(m) : null
  const r = Math.PI / 180, RING = 44
  // Sans piste retenue (calme, VRB, non mesuré) et sans position connue : pistes croisées au centre, aux bons caps
  // (une seule par numéro : des parallèles seraient superposées)
  const placed = ends.filter(e => typeof e.x === "number").length >= 4
  const crossed = () => ends.filter((e, i) => ends.findIndex(o => parseInt(o.name) === parseInt(e.name)) === i)
    .map(e => ({ ...e, x: -Math.sin(e.hdg * r), y: -Math.cos(e.hdg * r) }))
  const plan = rwyPlan(x.rwy || placed ? m : { ...m, _rwys: crossed() }, x.rwy)
  const main = ends.find(e => e.name === x.rwy) || ends[0]
  const a = parseInt(main.name), b = (a + 17) % 36 + 1, two = v => String(v).padStart(2, "0")
  const strips = plan || `<g transform="rotate(${main.hdg})"><rect x="-6" y="-23" width="12" height="46" rx="1" fill="var(--rwy)"/>
      <line y1="-10" y2="10" stroke="#fff" stroke-width="1.2" stroke-dasharray="4 3"/>
      <text y="20.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="#fff">${two(a)}</text>
      <text y="20.5" text-anchor="middle" font-size="7.5" font-weight="700" fill="#fff" transform="rotate(180)">${two(b)}</text></g>`

  let wind = ""
  if (x.vrb) wind = `<circle r="${RING}" fill="none" stroke="var(--wind)" stroke-width="3" stroke-dasharray="5 4.21"/>`
  if (sector) {
    const pt = d => `${(RING * Math.sin(d * r)).toFixed(1)} ${(-RING * Math.cos(d * r)).toFixed(1)}`
    const big = (sector.to - sector.from + 360) % 360 > 180 ? 1 : 0
    wind += `<path d="M${pt(sector.from)}A${RING} ${RING} 0 ${big} 1 ${pt(sector.to)}" fill="none" stroke="var(--wind)" stroke-width="5" opacity=".45"/>`
  }
  if (dir !== null) {
    // De 5 kt ou moins à 30 kt ou plus : la flèche s'allonge vers l'extérieur et s'épaissit
    const k = Math.max(0, Math.min(1, (m.wspd - 5) / 25)), f = v => v.toFixed(1)
    const tip = -38.5, h = 4 + 2.5 * k
    const arrow = `M0 ${f(tip - 7.5 - 8.5 * k)}V${tip}M${f(-h)} ${f(tip - h)}L0 ${tip}L${f(h)} ${f(tip - h)}`
    const w = 2.4 + 1.6 * k
    wind += `<g transform="rotate(${dir})" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${arrow}" stroke="var(--card)" stroke-width="${f(w + 2)}"/><path d="${arrow}" stroke="var(--wind)" stroke-width="${f(w)}"/></g>`
  }
  const top = dir === null ? 47 : Math.round(Math.max(47, 58 * Math.cos(dir * r)))   // place pour une flèche venant du nord
  const gust = m.wgst ? ` G${m.wgst}` : ""
  const force = x.rwy ? `${m.wspd} kt${gust}` : windText(m)
  const cap = (y, s, size, c, bold) => `<text y="${y}" text-anchor="middle" font-size="${size}" font-weight="${bold}" fill="var(${c})">${s}</text>`
  return `<svg class="rw" viewBox="-56 ${-top} 112 ${top + (sector ? 82 : 70)}" role="img" aria-label="${x.rwy ? `Piste ${x.rwy}, vent du ${m.wdir}°, ${force}${sector ? `, variable ${sector.txt}` : ""}` : `Pistes, vent : ${force}`}">
    <circle r="${RING}" fill="none" stroke="var(--line)"/>${x.vrb ? "" : `<line y1="-${RING}" y2="-38" stroke="var(--sub)" stroke-width="1.5"/>`}
    ${strips}${wind}
    ${cap(67, force, 12, x.rwy || x.vrb ? "--wind" : "--sub", 700)}${sector ? cap(79, sector.txt, 10, "--sub", 600) : ""}</svg>`
}

function metarCard(m, place, age, chart) {
  const cat = flightCat(m), c = ceilingFt(m), xw = xwindText(m), bc = badgeColors(m, cat)
  // La ou les valeurs qui dégradent la catégorie prennent sa couleur
  const bad = k => cat !== "VFR" && cat !== "?" && k === cat
  const num = v => typeof v === "number" ? `${v}°` : "–"
  const cell = (l, t, on) => `<div${on ? ` style="color:var(--c${cat})"` : ""}><i>${l}</i><b>${esc(t)}</b></div>`
  const fog = fogTag(m).replace(/^ · /, "")
  return `<div class="card">
    <div class="h"><b>${esc(m.icaoId)}</b><span class="b" style="background:${bc.bg};color:${bc.fg}">${cat}</span><span class="age">${age}</span></div>
    <p class="s">${place}</p>
    <div class="top"><div class="g">
      ${cell("Vent", windText(m))}${cell("Visibilité", visText(m), bad(catFrom(null, visSM(m))))}
      ${cell("Plafond", c !== null ? c + " ft" : noCloudData(m) ? "Non mesuré" : "Aucun", bad(catFrom(c, null)))}${cell("QNH", m.altim ? String(Math.round(m.altim)) : "–")}
    </div>${rwySVG(m)}</div>
    <div class="dec">${xw ? esc(xw.replace("🛬 ", "")) + "<br>" : ""}${num(m.temp)} / point de rosée ${num(m.dewp)}${fog ? " &nbsp;" + fog : ""} &nbsp; ${esc(cloudText(m))}</div>${trendHTML(m)}
    <pre>${esc(m.rawOb)}</pre>
    ${chart}</div>`
}

function buildHTML(d) {
  let card = `<p class="s">${esc(d.reason === "position" ? "Position indisponible" : d.reason === "réseau" ? "Réseau / NOAA indisponible" : d.err || "Données indisponibles")}</p>`
  if (d.metars.length) {
    const cards = d.metars.map(m => {
      const dist = m._rel ? "<br>À " + esc(m._rel) : m._d !== null && m._d !== undefined ? `, à ${Math.round(m._d)} km` : ""
      const aero = aeroText(m)
      return metarCard(m, esc(nameElev(m)) + dist + (aero ? "<br>Jour aéronautique " + esc(aero) : ""), ageHTML(m), "")
    })
    card = cards.length > 1 ? `<div class="cards">${cards.join("")}</div>` : cards[0]
  }
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root{color-scheme:light dark;--bg:#f4f6f9;--fg:#111;--sub:#5c6370;--card:#fff;--empty:#dfe3e8}
    @media(prefers-color-scheme:dark){:root{--bg:#15181d;--fg:#f2f2f2;--sub:#9aa0a8;--card:#1f232a;--empty:#2a2f37}}
    body{margin:0;padding:16px 14px 40px;background:var(--bg);color:var(--fg);font:15px -apple-system,system-ui}
    h2{font-size:13px;letter-spacing:.08em;color:var(--sub);margin:22px 4px 8px}
    .card{background:var(--card);border-radius:14px;padding:12px 14px;margin-bottom:10px}
    .h{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
    .h b{font-size:18px}
    .b{color:#fff;font-size:11px;font-weight:700;padding:2px 7px;border-radius:5px}
    .s{color:var(--sub);font-size:12px}
    .dec{margin-top:6px;font-size:13px}
    pre{white-space:pre-wrap;font:13px ui-monospace,Menlo,monospace;margin:8px 0 0;line-height:1.45}
    .stale{color:#e67e22;font-size:12px;margin:0 4px}
    :root{--line:#d5dae1;--rwy:#4a5361;--rwy2:#b4bbc6;--wind:#d35400;--cMVFR:#1f69a6;--cIFR:#c0392b;--cLIFR:#9426a8}
    .nt{opacity:.13}
    @media(prefers-color-scheme:dark){:root{--line:#3a414b;--rwy:#5d6776;--rwy2:#48515d;--wind:#ff9d4d;--cMVFR:#6db8f2;--cIFR:#ff8a7a;--cLIFR:#e08cf0}.nt{opacity:.42}}
    h2{font-size:17px;letter-spacing:0;color:var(--fg)}
    .card{padding:14px}
    .h b{font-size:24px;letter-spacing:-.01em}
    .age{margin-left:auto;font-size:13px;color:var(--sub)}
    p.s{margin:2px 0 0;font-size:13px;line-height:1.4}
    .top{display:flex;align-items:center;gap:12px;margin-top:12px}
    .g{flex:1;display:grid;grid-template-columns:1.25fr 1fr;gap:10px 12px}
    .g i{display:block;font-style:normal;font-size:12px;color:var(--sub)}
    .g b{font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
    .rw{width:112px;flex:none}
    .tr{margin-top:8px;padding-left:9px;border-left:3px solid var(--wind);font-size:13px;line-height:1.5}.tr b{color:var(--wind)}
    .dec{margin-top:12px;line-height:1.55}
    .calm{margin:12px 0 0;padding:9px 12px;border-radius:8px;background:rgba(46,204,113,.16);font-size:13px}
    .frise{margin:12px 2.5% 0 11.875%;gap:2px}.fl{display:none}
    .cards{display:grid;gap:10px}.card{margin:0;min-width:0}.card:only-child{grid-column:1/-1}
    @media(min-width:760px){.cards{grid-template-columns:1fr 1fr;align-items:start}}
    .h .age b{font-size:13px;letter-spacing:0}
  </style></head><body>
  ${d.stale ? `<p class="stale">⚠️ ${esc(staleLabel(d))} – dernières données en cache.</p>` : ""}
  ${(d.notes || []).map(n => `<p class="stale">${esc(n)}</p>`).join("")}
  <h2>${d.h1 ? esc(d.h1) : FIXED ? "METAR " + esc(FIXED) : "METAR le plus proche"}</h2>${card}
  <p style="text-align:center;margin:26px 0 8px"><button id="cc" style="font:inherit;font-size:13px;padding:8px 16px;border-radius:10px;border:1px solid var(--sub);background:transparent;color:var(--sub)">🗑 Vider le cache</button></p>
  <script>
    var ccArmed = false
    document.getElementById("cc").addEventListener("click", function () {
      if (!ccArmed) { ccArmed = true; this.textContent = "Confirmer : vider le cache ?"; return }
      location.href = "metar-cache://clear"
    })
  </script>
  </body></html>`
}

// ---------- Vider le cache ----------
// Supprime les dernières données mémorisées (position, bulletins du widget, pistes).
// Le dernier code OACI saisi est conservé.
function clearCache() {
  for (const n of ["metar_last_location.json", "metar_proche_nearest.json", "runways_cache_v2.json", "terrains_fr.json"].concat(FIXED ? [`metar_proche_${FIXED}.json`] : [])) {
    try { if (fm.fileExists(P(n))) fm.remove(P(n)) } catch (e) {}
  }
}
function attachCacheHandler(wv) {
  wv.shouldAllowRequest = req => {
    if (String(req.url).indexOf("metar-cache://") === 0) {
      clearCache()
      wv.evaluateJavaScript("var b=document.getElementById('cc');b.textContent='✓ Cache vidé';b.disabled=true;b.style.opacity=.6", false)
      return false
    }
    return true
  }
}

// ---------- Main ----------
const data = await getData()
if (config.runsInWidget) {
  Script.setWidget(buildWidget(data))
} else {
  const wv = new WebView()
  attachCacheHandler(wv)
  await wv.loadHTML(buildHTML(data))
  await wv.present(true)
}
Script.complete()