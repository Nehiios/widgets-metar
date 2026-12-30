// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: orange; icon-glyph: sun;
//
// Bulletin météo aéronautique du matin : les 3 terrains les plus proches, le premier en détail,
// avec le meilleur créneau de vol, le vent en altitude, les SIGMET, les NOTAM et les liens vers les cartes TEMSI et WINTEM.
//
// Lancé par une automatisation de l'app Raccourcis (« Exécuter le script », 7h10) : envoie une notification.
// Lancé depuis Scriptable, ou en touchant la notification : affiche le bulletin complet, avec les données du moment.
//
// Sources, sans clé ni compte : aviationweather.gov (NOAA) pour les METAR, TAF et SIGMET,
// Open-Meteo (CC BY 4.0, usage personnel) pour le vent et la température en altitude,
// SOFIA-Briefing (DGAC / SIA) pour les NOTAM et les liens des cartes de Météo-France.

const LIST_N = 3        // nombre de terrains du bulletin
const FRISE_H = 12      // nombre d'heures de la frise TAF et de la tendance
const CEIL_H = 12       // nombre d'heures des graphiques du TAF

const HEX = { VFR: "#2ecc71", MVFR: "#3498db", IFR: "#e74c3c", LIFR: "#c039d6", "?": "#8e8e93" }
// La nuit : mêmes couleurs assombries (60 % de la couleur, 40 % de #15181d)
const HEX_NIGHT = Object.fromEntries(Object.entries(HEX).map(([k, v]) => [k,
  "#" + [1, 3, 5].map((i, n) => Math.round(parseInt(v.slice(i, i + 2), 16) * 0.6 + [21, 24, 29][n] * 0.4).toString(16).padStart(2, "0")).join("")]))
const CAT_RANK = { "?": -1, VFR: 0, MVFR: 1, IFR: 2, LIFR: 3 }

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
let terrainsPromise = null, siaDate = "" // édition du SIA dont viennent les pistes
const getTerrains = () => terrainsPromise || (terrainsPromise = loadTerrains())
async function loadTerrains() {
  const path = P("terrains_fr.json")
  let saved = null
  try { if (fm.fileExists(path)) saved = JSON.parse(fm.readString(path)) } catch (e) {}
  if (saved && saved.v === TERRAINS_V && Date.now() - saved.recu < 7 * 86400000) { siaDate = saved.sia; return saved.terrains }
  try {
    const req = new Request(TERRAINS_URL)
    req.timeoutInterval = 8
    const { maj, sia, terrains } = await req.loadJSON()
    if (!terrains || !Object.keys(terrains).length) throw new Error("Fichier des terrains illisible")
    try { fm.writeString(path, JSON.stringify({ v: TERRAINS_V, recu: Date.now(), maj, sia, terrains })) } catch (e) {}
    siaDate = sia
    return terrains
  } catch (e) {
    siaDate = saved ? saved.sia : ""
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
  if (terrain && terrain.pistes.length) return terrain.pistes.map(([name, hdg, x, y, len, srf, dthr, lda]) => ({ name, hdg, x, y, len, srf, dthr, lda, sia: lda === undefined ? undefined : siaDate }))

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

// Historique des METAR sur HIST_H heures (vue détaillée uniquement)
const HIST_H = 6
async function attachHistory(metars) {
  if (!metars.length) return
  const conv = data => data.filter(x => x.obsTime).sort((a, b) => a.obsTime - b.obsTime)
    .map(x => {
      const cavok = (x.rawOb || "").includes("CAVOK")
      const v = visSM(x)
      const vis = cavok || String(x.visib).includes("+") ? 10 : v === null ? null : Math.min(10, v * 1.609)
      const c = ceilingFt(x)
      return { t: x.obsTime, vis, ceil: c === null ? 5000 : Math.min(5000, c), noCeil: c === null || c > 5000, unk: noCloudData(x), wdir: x.wdir, wspd: x.wspd, wgst: x.wgst, sec: windSector(x),
        visTxt: visText(x), ceilTxt: c !== null ? c + " ft" : noCloudData(x) ? "Non mesuré" : "Aucun", cat: flightCat(x) }
    })
  await Promise.all(metars.map(async m => {
    m._hist = []
    const urls = [
      `https://aviationweather.gov/api/data/metar?ids=${m.icaoId}&format=json&hours=${HIST_H + 1}`,
      // requête de secours par zone (même mécanisme que la recherche de la station)
      `https://aviationweather.gov/api/data/metar?bbox=${[m.lat - 0.1, m.lon - 0.15, m.lat + 0.1, m.lon + 0.15].map(x => x.toFixed(3)).join(",")}&format=json&hours=${HIST_H + 1}`
    ]
    const byT = new Map()
    const add = arr => arr.forEach(h => byT.set(h.t, h))
    add(conv([m])) // le bulletin affiché fait toujours partie de l'historique
    const complete = () => byT.size >= 3 && Math.max(...byT.keys()) >= m.obsTime && fresh()
    // un historique est jugé complet s'il contient assez de relevés réguliers jusqu'au dernier bulletin
    const fresh = () => {
      const ts = [...byT.keys()].sort((a, b) => a - b)
      return ts.length >= 3 && ts.every((t, i) => i === 0 || t - ts[i - 1] <= 3900)
    }
    for (const u of urls) {
      try {
        const data = await loadJSON(u)
        const own = data.filter(x => x.icaoId === m.icaoId)
        add(conv(own))
        // Un METAR plus récent est parfois déjà dans l'historique : la carte affiche alors celui-là
        const last = own.filter(x => x.rawOb && x.obsTime > m.obsTime).sort((a, b) => b.obsTime - a.obsTime)[0]
        if (last) Object.assign(m, { fltCat: undefined, wgst: undefined, vertVis: undefined, clouds: [] }, last)
      } catch (e) {}
      if (complete()) break
    }
    m._hist = [...byT.values()].sort((a, b) => a.t - b.t)
  }))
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

// ---------- Décodage TAF ----------
function tafLines(t) {
  return (t.rawTAF || "")
    .replace(/\s+(BECMG|TEMPO|FM\d{6}|PROB\d{2}(?:\s+TEMPO)?)/g, "\n$1")
    .replace(/\n(PROB\d{2})\n(TEMPO)/g, "\n$1 $2")
}
function tafValidity(t) {
  const f = typeof t.validTimeFrom === "number" ? new Date(t.validTimeFrom * 1000) : null
  const to = typeof t.validTimeTo === "number" ? new Date(t.validTimeTo * 1000) : null
  const iss = t.issueTime ? new Date(t.issueTime) : null
  const dd = d => String(d.getUTCDate()).padStart(2, "0") + "/" + String(d.getUTCHours()).padStart(2, "0") + "Z"
  let s = ""
  if (iss && !isNaN(iss)) {
    const min = Math.max(0, Math.round((Date.now() - iss.getTime()) / 60000))
    const h = Math.floor(min / 60), mm = min % 60
    s = min < 60 ? `il y a ${min} min` : `il y a ${h}h${mm ? String(mm).padStart(2, "0") : ""}`
  }
  if (f && to) s += `${s ? " · " : ""}${dd(f)}→${dd(to)}`
  return s
}

// Visibilité verticale d'une période de TAF, en centaines de pieds comme dans les METAR (la NOAA la donne ici en pieds).
// La NOAA la recopie parfois sur les périodes suivantes : on l'ignore quand la période annonce de vrais nuages.
function tafVV(f) {
  if (!f.vertVis) return null
  const cl = (f.clouds || []).filter(c => c.cover)
  return !cl.length || cl.some(c => ["OVX", "VV"].includes(c.cover)) ? f.vertVis / 100 : null
}

// Applique les champs définis d'une période sur un état météo
function merge(state, f) {
  const s = { ...state }
  if (f.visib !== undefined && f.visib !== null) s.visib = f.visib
  if (Array.isArray(f.clouds) && f.clouds.length) {
    const clear = f.clouds.some(c => ["SKC", "CLR", "NSC", "NCD", "CAVOK"].includes(c.cover))
    s.clouds = clear ? [] : f.clouds
    s.vertVis = null // de nouveaux nuages remplacent un ciel invisible (VV)
  }
  const vv = tafVV(f)
  if (vv) s.vertVis = vv
  return s
}
function stateCat(s) {
  if (s.visib === undefined && !s.clouds) return "?"
  return catFrom(ceilingFt(s), visSM(s))
}

// Catégorie prévue heure par heure : { base, tempo } pour chacune des FRISE_H heures
// Fin de la transition d'un BECMG : champ timeBec de la NOAA (timeTo, lui, court jusqu'au groupe suivant)
function becEnd(f) {
  let end = f.timeBec
  if (typeof end === "string") end = Date.parse(end) / 1000
  if (!(typeof end === "number" && end >= f.timeFrom)) end = Math.min(f.timeTo || f.timeFrom, f.timeFrom + 7200)
  return end
}

function tafTimeline(t) {
  const fc = (t.fcsts || []).slice().sort((a, b) => a.timeFrom - b.timeFrom)
  const start = new Date(); start.setMinutes(0, 0, 0)
  const out = []
  for (let i = 0; i < FRISE_H; i++) {
    const hStart = start.getTime() / 1000 + i * 3600
    const mid = hStart + 1800
    if ((t.validTimeFrom && mid < t.validTimeFrom) || (t.validTimeTo && mid > t.validTimeTo) || !fc.length) {
      out.push({ time: new Date(hStart * 1000), base: "?", tempo: null })
      continue
    }
    // État de base : période initiale + FM + BECMG.
    // Règle de préparation de vol : un BECMG qui dégrade compte dès son début,
    // un BECMG qui améliore ne compte qu'à sa fin.
    let st = {}
    for (const f of fc) {
      const ch = f.fcstChange
      if (ch === "TEMPO" || ch === "PROB") continue
      if (ch === "BECMG") {
        const after = merge(st, f)
        const worse = CAT_RANK[stateCat(after)] > CAT_RANK[stateCat(st)]
        if ((worse ? f.timeFrom : becEnd(f)) <= mid) st = after
      } else if (f.timeFrom <= mid) {
        st = merge({}, f)
      }
    }
    const base = stateCat(st)
    // TEMPO / PROB actifs à cette heure : on garde le pire
    let tempo = null
    for (const f of fc) {
      const ch = f.fcstChange
      if ((ch === "TEMPO" || ch === "PROB" || f.probability) && ch !== "FM" && ch !== "BECMG" &&
          f.timeFrom <= mid && mid < f.timeTo) {
        const c = stateCat(merge(st, f))
        if (CAT_RANK[c] > CAT_RANK[base] && (!tempo || CAT_RANK[c] > CAT_RANK[tempo])) tempo = c
      }
    }
    out.push({ time: new Date(hStart * 1000), base, tempo })
  }
  return out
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

// ---------- Vue détaillée (dans l'app) ----------
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]))

function friseHTML(t) {
  if (!(t.fcsts || []).length) return ""
  const tl = tafTimeline(t)
  const nights = nightRanges(t.lat, t.lon, tl[0].time.getTime() / 1000, tl[0].time.getTime() / 1000 + FRISE_H * 3600)
  const cells = tl.map((h, i) => {
    const lbl = String(h.time.getUTCHours()).padStart(2, "0")
    const night = inRanges(nights, h.time.getTime() / 1000 + 1800)
    const hex = night ? HEX_NIGHT : HEX
    return `<div class="fc">
      <div class="ft" style="background:${h.tempo ? hex[h.tempo] : "transparent"}"></div>
      <div class="fb" style="background:${h.base === "?" ? "var(--empty)" : hex[h.base]}"></div>
      <div class="fl">${i % 2 === 0 ? lbl + "Z" : ""}</div></div>`
  }).join("")
  return `<div class="frise">${cells}</div>`
}

// Étiquettes TEMPO / PROB au-dessus d'un graphique de TAF : texte au-dessus d'un trait qui couvre la période,
// une ligne de plus dès que deux se toucheraient. h : hauteur à ajouter en haut du graphique.
function tagBand(tags, right) {
  const TAG_H = 13, rows = []
  for (const g of tags.sort((p, q) => p.x - q.x || q.end - p.end)) {
    const w = g.txt.length * 6.2                            // largeur prudente, pour le plus petit écran
    g.tx = Math.min(g.x, right - w)
    g.row = rows.findIndex(end => g.tx >= end - 0.1)
    if (g.row < 0) g.row = rows.push(0) - 1
    rows[g.row] = Math.max(g.end, g.tx + w + 5)
  }
  const h = rows.length * TAG_H
  const svg = tags.map(g => {
    const y = 8 - h + (g.row + 1) * TAG_H
    return `<text x="${g.tx.toFixed(1)}" y="${y}" class="ax" style="fill:${g.fill}">${g.txt}</text>`
      + `<line x1="${g.x.toFixed(1)}" x2="${g.end.toFixed(1)}" y1="${y + 3}" y2="${y + 3}" stroke="${g.col}" stroke-width="2"${g.prob ? ' stroke-dasharray="2 2"' : ""}/>`
  }).join("")
  return { h, svg }
}

// Graphique du plafond prévu par le TAF sur CEIL_H heures :
// ligne pleine = prévision de base (FM, BECMG en rampe), zone colorée = TEMPO, zone claire = PROB
function tafCeilSVG(t, z) { // z : version agrandie (voir ZOOMS)
  const fc = (t.fcsts || []).slice().sort((a, b) => a.timeFrom - b.timeFrom)
  if (!fc.length) return ""
  const t0 = Math.floor(Date.now() / 3600000) * 3600, t1 = t0 + CEIL_H * 3600
  if (t.validTimeTo && t.validTimeTo < t0) return ""

  const norm = c => (c === null || c === undefined || c > 5000) ? null : c
  const ceilOf = st => norm(ceilingFt(st))
  const isTempo = f => (f.fcstChange === "TEMPO" || f.fcstChange === "PROB" || f.probability) &&
    f.fcstChange !== "FM" && f.fcstChange !== "BECMG"

  // Points clés de la ligne de base : { t, c } (c = null : pas de plafond)
  let st = {}
  const pts = []
  for (const f of fc.filter(f => !isTempo(f))) {
    const before = ceilOf(st)
    if (f.fcstChange === "BECMG") {
      st = merge(st, f)
      pts.push({ t: f.timeFrom, c: before }, { t: becEnd(f), c: ceilOf(st) })
    } else {
      st = merge({}, f) // période initiale ou FM : remplace tout l'état
      if (pts.length) pts.push({ t: f.timeFrom, c: before })
      pts.push({ t: f.timeFrom, c: ceilOf(st) })
    }
  }
  if (!pts.length) return ""
  pts.sort((a, b) => a.t - b.t)
  pts.push({ t: Math.max(t1, pts[pts.length - 1].t), c: ceilOf(st) })

  // TEMPO / PROB qui détériorent le plafond
  const tempos = fc.filter(isTempo).filter(f => f.timeTo > t0 && f.timeFrom < t1).map(f => {
    const hasCloud = Array.isArray(f.clouds) && f.clouds.length
    const clear = hasCloud && f.clouds.some(c => ["SKC", "CLR", "NSC", "NCD", "CAVOK"].includes(c.cover))
    const vv = tafVV(f)
    const c = hasCloud && !clear || vv ? norm(ceilingFt({ clouds: clear ? [] : f.clouds, vertVis: vv })) : null
    return { from: f.timeFrom, to: f.timeTo, prob: f.probability || (f.fcstChange === "PROB" ? 30 : 0), c }
  }).filter(x => x.c !== null)

  // Échelle : plus haut plafond affiché (+15 %), arrondi, minimum 1000 ft
  const vals = []
  const lastBefore = pts.filter(p => p.t < t0).pop()
  if (lastBefore && lastBefore.c !== null) vals.push(lastBefore.c)
  pts.filter(p => p.t >= t0 && p.t <= t1 && p.c !== null).forEach(p => vals.push(p.c))
  tempos.forEach(x => vals.push(x.c))
  const CMAX = [1000, 1500, 2000, 3000, 5000].find(v => v >= (vals.length ? Math.max(...vals) : 0) * 1.15) || 5000

  const W = z ? z.W : 320, L = 38, R = 8, PH = z ? z.H - 57 : 62
  const yNoCeil = 21, y2 = 41, yb = y2 + PH
  const X = tt => L + (tt - t0) / (t1 - t0) * (W - L - R)
  const yCeil = c => y2 + (1 - Math.min(CMAX, c) / CMAX) * PH
  const yOf = c => c === null ? yNoCeil : yCeil(c)
  const ys = pts.map(p => ({ t: p.t, y: yOf(p.c), open: p.c === null }))
  const baseY = tt => {
    for (let i = 0; i < ys.length - 1; i++) {
      const a = ys[i], b = ys[i + 1]
      if (tt >= a.t && tt < b.t) return a.y + (b.y - a.y) * (tt - a.t) / (b.t - a.t)
    }
    return ys[ys.length - 1].y
  }

  // Fond coloré par catégorie (seuils de plafond)
  const zone = (ya, yb2, cat) => `<rect x="${L}" y="${Math.min(ya, yb2)}" width="${W - L - R}" height="${Math.abs(yb2 - ya)}" fill="${HEX[cat]}" opacity=".2"/>`
  const bands = [[0, 500, "LIFR"], [500, 1000, "IFR"], [1000, 3000, "MVFR"], [3000, 5000, "VFR"]]
    .filter(([a]) => a < CMAX).map(([a, b, c]) => zone(yCeil(a), yCeil(Math.min(b, CMAX)), c)).join("")
    + `<rect x="${L}" y="${yNoCeil - 5}" width="${W - L - R}" height="10" fill="${HEX.VFR}" opacity=".15"/>`

  // Zones TEMPO / PROB : entre la ligne de base et le plafond annoncé, là où il est plus bas
  let zones = "", patDefs = ""
  const tags = [] // étiquettes TEMPO / PROB, placées au-dessus du graphique
  const pats = new Set()
  for (const x of tempos) {
    const yT = yCeil(x.c)
    const a = Math.max(x.from, t0), b = Math.min(x.to, t1)
    const runs = []
    let run = null
    for (let tt = a; tt <= b + 1; tt += 600) {
      const q = Math.min(tt, b), yBase = baseY(q)
      if (yT > yBase + 0.5) { (run = run || []).push({ x: X(q), yBase }) } else if (run) { runs.push(run); run = null }
    }
    if (run) runs.push(run)
    const col = HEX[catFrom(x.c, null)]
    // Hachures : restent visibles même quand la zone est de la même couleur que le fond
    const pid = `hp-${t.icaoId}-${col.slice(1)}${z ? z.id : ""}`
    if (!pats.has(pid)) {
      pats.add(pid)
      patDefs += `<pattern id="${pid}" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="4" height="4" fill="${col}" opacity=".3"/><line x1="0" y1="0" x2="0" y2="4" stroke="${col}" stroke-width="2"/></pattern>`
    }
    if (runs.some(r => r.length > 1)) tags.push({ x: X(a), end: X(b), prob: x.prob, col, fill: `var(--c${catFrom(x.c, null)},var(--fg))`, txt: `${x.prob ? "P" + x.prob : "TEMPO"} ${x.c}` })
    for (const r of runs) {
      if (r.length < 2) continue
      const top = r.map(q => `${q.x.toFixed(1)},${q.yBase.toFixed(1)}`)
      const bot = r.slice().reverse().map(q => `${q.x.toFixed(1)},${yT.toFixed(1)}`)
      zones += `<polygon points="${top.concat(bot).join(" ")}" fill="url(#${pid})" opacity="${x.prob ? 0.55 : 1}" stroke="${col}" stroke-width="1"/>`
        + `<line x1="${r[0].x.toFixed(1)}" x2="${r[r.length - 1].x.toFixed(1)}" y1="${yT.toFixed(1)}" y2="${yT.toFixed(1)}" stroke="${col}" stroke-width="2" stroke-dasharray="${x.prob ? "2 2" : "none"}"/>`
    }
  }

  const band = tagBand(tags, W - R), titleY = 8 - band.h  // la bande s'ajoute en haut, le graphique ne bouge pas

  // Ligne de base : pleine, en pointillés quand elle rejoint ou quitte « sans plafond »
  let line = ""
  for (let i = 1; i < ys.length; i++) {
    const a = ys[i - 1], b = ys[i]
    if (b.t < t0 - 1 || a.t > t1 + 1) continue
    if (a.t === b.t && a.y === b.y) continue
    line += `<line x1="${X(a.t).toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${X(b.t).toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="var(--fg)" stroke-width="2" stroke-linecap="round"${a.open || b.open ? ' stroke-dasharray="3 3" opacity=".6"' : ""}/>`
  }

  const lbl = (x, y, s, anchor = "end") => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="ax">${s}</text>`
  const TICKS = { 1000: [0, 250, 500, 750, 1000], 1500: [0, 500, 1000, 1500], 2000: [0, 500, 1000, 1500, 2000],
    3000: z ? [0, 500, 1000, 1500, 2000, 2500, 3000] : [0, 1000, 2000, 3000], 5000: z ? [0, 1000, 2000, 3000, 4000, 5000] : [0, 1000, 3000, 5000] }
  const ticks = TICKS[CMAX].map(c => lbl(L - 4, yCeil(c) + 3, String(c)) + `<line x1="${L}" x2="${W - R}" y1="${yCeil(c)}" y2="${yCeil(c)}" class="gl"/>`).join("")
  let timeTicks = ""
  const STEP = z ? 3600 : CEIL_H > 12 ? 14400 : 7200 // repères toutes les 4 h (24 h) ou 2 h, 1 h en grand
  for (let tt = Math.ceil(t0 / STEP) * STEP; tt <= t1; tt += STEP) {
    const x = X(tt), hh = String(new Date(tt * 1000).getUTCHours()).padStart(2, "0")
    timeTicks += `<line x1="${x}" x2="${x}" y1="${y2}" y2="${yb}" class="gl"/>` + lbl(x, yb + 12, hh + "Z", "middle")
  }
  const nowX = X(Date.now() / 1000)
  const id = `tc-${t.icaoId}${z ? z.id : ""}`
  // Hors période de validité du TAF : zone grisée, comme sur la frise
  const xa = Math.max(L, Math.min(W - R, X(t.validTimeFrom || t0)))
  const xb = Math.max(L, Math.min(W - R, X(t.validTimeTo || t1)))
  const gTop = yNoCeil - 6, gH = yb - gTop
  const nightR = nightRanges(t.lat, t.lon, t0, t1)
  const nightRects = nightR.map(([a, b]) => `<rect x="${X(a).toFixed(1)}" y="${gTop}" width="${(X(b) - X(a)).toFixed(1)}" height="${gH}" fill="#000" class="nt"/>`).join("")
  let greyed = ""
  if (xa - L > 0.5) greyed += `<rect x="${L}" y="${gTop}" width="${(xa - L).toFixed(1)}" height="${gH}" fill="var(--empty)" opacity=".92"/>`
  if (W - R - xb > 0.5) greyed += `<rect x="${xb.toFixed(1)}" y="${gTop}" width="${(W - R - xb).toFixed(1)}" height="${gH}" fill="var(--empty)" opacity=".92"/>`
    + `<text x="${(xb + 4).toFixed(1)}" y="${(y2 + 12).toFixed(1)}" class="ax">fin du TAF</text>`
  return `<svg class="hist" viewBox="0 ${-band.h} ${W} ${yb + 16 + band.h}" ${plotData(t0, t1, L, W - R, yNoCeil - 6, yb)} role="img" aria-label="Plafond prévu par le TAF sur ${CEIL_H} h">
    <defs>${patDefs}<clipPath id="${id}"><rect x="${xa.toFixed(1)}" y="${gTop}" width="${Math.max(0, xb - xa).toFixed(1)}" height="${gH}"/></clipPath></defs>
    ${bands}${timeTicks}${ticks}${nightRects}${greyed}
    ${lbl(L, titleY, "Plafond prévu (ft) · zone = TEMPO, claire = PROB", "start")}${nightR.length ? lbl(W - R, titleY, "▒ nuit", "end") : ""}${lbl(L - 4, yNoCeil + 3, "sans")}${band.svg}
    <g clip-path="url(#${id})">${zones}${line}</g>
    <line x1="${nowX.toFixed(1)}" x2="${nowX.toFixed(1)}" y1="${y2}" y2="${yb}" stroke="var(--fg)" stroke-width="1" stroke-dasharray="2 2" opacity=".5"/>
  </svg>`
}

// ---------- Graphiques de vent ----------
// Cadre commun : vitesse en trait plein, rafales en orange, flèches = d'où vient le vent (○ = VRB) sous le graphique
const windNum = v => typeof v === "number"
function windFrame({ t0, t1, top, title, x, before = "", band = { h: 0, svg: "" }, arrows, draw, label, z }) {
  const W = z ? z.W : 320, L = 38, R = 8, PH = z ? z.H - 48 : 50, T = 16, yb = T + PH
  const KMAX = [10, 20, 30, 40, 60, 80, 120].find(v => v >= top * 1.1) || 160
  const X = t => L + (Math.max(t0, Math.min(t1, t)) - t0) / (t1 - t0) * (W - L - R)
  const Y = v => T + (1 - Math.min(KMAX, v) / KMAX) * PH
  const lbl = (px, y, s, anchor = "end") => `<text x="${px}" y="${y}" text-anchor="${anchor}" class="ax">${s}</text>`
  const kts = z ? KMAX <= 30 ? 5 : KMAX <= 80 ? 10 : 20 : KMAX / 2, step = z ? 3600 : 7200 // repères plus serrés en grand
  const ticks = Array.from({ length: Math.round(KMAX / kts) + 1 }, (_, i) => i * kts).map(v => lbl(L - 4, Y(v) + 3, v) + `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="gl"/>`).join("")
  let hours = ""
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step)
    hours += `<line x1="${X(t).toFixed(1)}" x2="${X(t).toFixed(1)}" y1="${T}" y2="${yb}" class="gl"/>` + lbl(X(t).toFixed(1), yb + 28, String(new Date(t * 1000).getUTCHours()).padStart(2, "0") + "Z", "middle")
  const nights = nightRanges(x && x.lat, x && x.lon, t0, t1)
  const night = nights.map(([a, b]) => `<rect x="${X(a).toFixed(1)}" y="${T}" width="${(X(b) - X(a)).toFixed(1)}" height="${PH}" fill="#000" class="nt"/>`).join("")
  // Flèches : au moins 16 unités entre deux, la plus récente d'abord, pas contre le bord gauche (légende) ; aucune par vent calme
  let dirs = "", last = Infinity
  for (const a of arrows.slice().sort((p, q) => q.t - p.t)) {
    const px = X(a.t)
    if (last - px < 16 || px < L + 6 || !a.s || (a.dir !== "VRB" && !windNum(a.dir))) continue
    last = px
    dirs += a.dir === "VRB"
      ? `<circle cx="${px.toFixed(1)}" cy="${yb + 10}" r="2.6" fill="none" stroke="var(--wind)" stroke-width="1.5"/>`
      : `<path transform="translate(${px.toFixed(1)} ${yb + 10}) rotate(${a.dir})" d="M0 -5.5V5M-3 1.8L0 5L3 1.8" fill="none" stroke="var(--wind)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`
  }
  const titleY = 8 - band.h
  return `<svg class="hist" viewBox="0 ${-band.h} ${W} ${yb + 32 + band.h}" ${plotData(t0, t1, L, W - R, T, yb)} role="img" aria-label="${label}">
    ${hours}${ticks}${night}${before ? before(X, T, PH) : ""}
    ${lbl(L, titleY, title, "start")}${dirs.includes("<circle") ? lbl(L - 4, yb + 13, "○ VRB") : ""}${nights.length ? lbl(W - R, titleY, "▒ nuit", "end") : ""}${band.svg}
    ${draw(X, Y)}${dirs}
  </svg>`
}

// Hachures orange TEMPO / PROB : du vent moyen (s) à la rafale (g) sur la période a → b, bords en pointillés pour PROB
function windHatch(X, Y, list, pid) {
  if (!list.length) return ""
  return `<defs><pattern id="${pid}" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" stroke="var(--wind)" stroke-width="1.6"/></pattern></defs>`
    + list.map(x => {
      const xa = X(x.a).toFixed(1), xb = X(x.b).toFixed(1), edge = v => `<line x1="${xa}" x2="${xb}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="var(--wind)" stroke-width="2"${x.prob ? ' stroke-dasharray="2 2"' : ""}/>`
      return `<rect x="${xa}" y="${Y(x.g).toFixed(1)}" width="${(xb - xa).toFixed(1)}" height="${(Y(x.s) - Y(x.g)).toFixed(1)}" fill="url(#${pid})" opacity="${x.prob ? 0.45 : 0.8}"/>` + edge(x.s) + (x.g > x.s ? edge(x.g) : "")
    }).join("")
}
const windNow = (X, Y) => { const x = X(Date.now() / 1000).toFixed(1); return `<line x1="${x}" x2="${x}" y1="16" y2="${Y(0)}" stroke="var(--fg)" stroke-width="1" stroke-dasharray="2 2" opacity=".5"/>` }

// Vent prévu par le TAF sur CEIL_H heures : base (FM, BECMG en rampe), TEMPO et PROB en hachures
function tafWindSVG(t, z) {
  const fc = (t.fcsts || []).filter(f => windNum(f.wspd)).sort((a, b) => a.timeFrom - b.timeFrom)
  const t0 = Math.floor(Date.now() / 3600000) * 3600, t1 = t0 + CEIL_H * 3600
  const from = Math.max(t0, t.validTimeFrom || t0), to = Math.min(t1, t.validTimeTo || t1)
  if (to <= from) return ""
  const isTempo = f => (f.fcstChange === "TEMPO" || f.fcstChange === "PROB" || f.probability) && f.fcstChange !== "FM" && f.fcstChange !== "BECMG"
  const val = f => ({ s: f.wspd, g: Math.max(f.wspd, f.wgst || 0), dir: f.wdir })

  // Points clés { t, s, g } (g = s sans rafale) et changements de direction
  const keys = [], turns = []
  let cur = null
  for (const f of fc.filter(f => !isTempo(f))) {
    const v = val(f), bec = f.fcstChange === "BECMG" && cur, end = bec ? becEnd(f) : f.timeFrom
    if (cur) keys.push({ ...cur, t: f.timeFrom })
    keys.push({ ...v, t: end })
    turns.push({ t: (f.timeFrom + end) / 2, dir: v.dir })
    cur = v
  }
  if (!cur) return ""
  keys.push({ ...cur, t: Math.max(t1, keys[keys.length - 1].t) })
  const at = tt => {
    if (tt <= keys[0].t) return keys[0]
    for (let i = keys.length - 1; i > 0; i--) {
      const a = keys[i - 1], b = keys[i]
      if (tt >= a.t && tt <= b.t) { const k = b.t > a.t ? (tt - a.t) / (b.t - a.t) : 1; return { s: a.s + (b.s - a.s) * k, g: a.g + (b.g - a.g) * k } }
    }
    return cur
  }
  const line = [{ t: from, ...at(from) }, ...keys.filter(k => k.t > from && k.t < to), { t: to, ...at(to - 1) }].map(({ t, s, g }) => ({ t, s, g }))
  const tempos = fc.filter(isTempo).filter(f => f.timeTo > from && f.timeFrom < to)
    .map(f => ({ ...val(f), a: Math.max(f.timeFrom, from), b: Math.min(f.timeTo, to), prob: f.probability || (f.fcstChange === "PROB" ? 30 : 0), txt: windText(f) }))

  const right = (z ? z.W : 320) - 8, X0 = tt => 38 + (tt - t0) / (t1 - t0) * (right - 38) // même échelle que windFrame, pour les étiquettes
  const band = tagBand(tempos.map(x => ({ x: X0(x.a), end: X0(x.b), prob: x.prob, col: "var(--wind)", fill: "var(--wind)", txt: `${x.prob ? "P" + x.prob : "TEMPO"} ${x.txt}` })), right)
  const draw = (X, Y) => {
    const p = (k, v) => `${X(k.t).toFixed(1)},${Y(v).toFixed(1)}`
    let s = ""
    if (line.some(k => k.g > k.s)) s += `<polygon points="${line.map(k => p(k, k.g)).concat(line.slice().reverse().map(k => p(k, k.s))).join(" ")}" fill="var(--wind)" opacity=".35"/>`
    s += windHatch(X, Y, tempos, `hw-${t.icaoId}${z ? z.id : ""}`)
    return s + `<polyline points="${line.map(k => p(k, k.s)).join(" ")}" fill="none" stroke="var(--fg)" stroke-width="2" stroke-linejoin="round"/>`
      + windNow(X, Y)
  }
  // Hors période de validité du TAF : zone grisée, comme sur le graphique du plafond
  const before = (X, T, PH) => [[t0, from], [to, t1]].filter(([a, b]) => b > a)
    .map(([a, b]) => `<rect x="${X(a).toFixed(1)}" y="${T}" width="${(X(b) - X(a)).toFixed(1)}" height="${PH}" fill="var(--empty)" opacity=".92"/>`).join("")
  const arrows = []
  for (let tt = t0 + 1800; tt < t1; tt += 3600) if (tt > from && tt < to) {
    const turn = turns.filter(q => q.t <= tt).pop() || turns[0]
    arrows.push({ t: tt, dir: turn.dir, s: at(tt).s })
  }
  const notes = [line.some(k => k.g > k.s) || tempos.some(x => x.g > x.s) ? "orange = rafales" : "", tempos.length ? "hachures = TEMPO" : ""].filter(Boolean).join(", ")
  return windFrame({ z, t0, t1, x: t, top: Math.max(...line.map(k => k.g), ...tempos.map(x => x.g)), draw, before, band, arrows,
    title: "Vent prévu (kt)" + (notes ? " · " + notes : ""), label: `Vent prévu par le TAF sur ${CEIL_H} h` })
}

// Couleurs du badge de catégorie, accordées à la frise TAF : claires de jour (texte noir), foncées de nuit (texte blanc).
// Comme pour la première case de la frise, c'est le milieu de l'heure en cours qui décide.
function badgeColors(x, cat) {
  const mid = Math.floor(Date.now() / 3600000) * 3600 + 1800
  const night = nightRanges(x.lat, x.lon, mid, mid + 1).length > 0
  return { bg: (night ? HEX_NIGHT : HEX)[cat] || HEX["?"], fg: night ? "#ffffff" : "#000000" }
}
// Plan des pistes à leur vraie place (nord en haut), quand le fichier des terrains donne la position
// d'au moins deux pistes. La piste retenue est en foncé, les autres en clair ; sans piste retenue
// (best absent), toutes au même niveau. Sinon : null. big : pour le schéma agrandi (une piste suffit, textes et traits plus fins).
function rwyPlan(m, best, big) {
  const S = big ? { r: 27, on: 6.4, off: 5, w: [6.2, 5, 0.7, 4.8, 3.8] } : { r: 23, on: 9, off: 7.5, w: [8, 6, 0.9, 5, 3.5] }
  const pos = m._rwys.filter(e => typeof e.x === "number")   // les deux extrémités d'une piste se suivent
  if (pos.length < (big ? 2 : 4) || (best && !pos.some(e => e.name === best))) return null
  const xs = pos.map(e => e.x), ys = pos.map(e => e.y)
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const k = S.r / Math.max(...pos.map(e => Math.hypot(e.x - cx, e.y - cy)))
  const pts = pos.map(e => ({ name: e.name, x: (e.x - cx) * k, y: (cy - e.y) * k, off: e.dthr && e.len ? e.dthr / e.len : 0 }))
  const pairs = []
  for (let i = 0; i < pts.length; i += 2) pairs.push([pts[i], pts[i + 1]])
  const isBest = p => !!best && p.some(e => e.name === best)
  pairs.sort((p, q) => isBest(p) - isBest(q))                // la piste retenue passe au-dessus
  const seg = ([a, b], w, c, extra = "") => `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${c}" stroke-width="${w}"${extra}/>`
  // Seuil décalé (schéma agrandi) : barre blanche en travers de la piste, à sa place
  const bar = (e, o, w) => {
    if (!big || !(e.off > 0 && e.off < 0.9)) return ""
    const d = Math.hypot(o.x - e.x, o.y - e.y) || 1, ux = (o.x - e.x) / d, uy = (o.y - e.y) / d, x = e.x + ux * d * e.off, y = e.y + uy * d * e.off
    return `<line x1="${(x - uy * w).toFixed(1)}" y1="${(y + ux * w).toFixed(1)}" x2="${(x + uy * w).toFixed(1)}" y2="${(y - ux * w).toFixed(1)}" stroke="#fff" stroke-width=".9"/>`
  }
  const bars = p => { const w = isBest(p) ? S.w[1] / 2 : S.w[4] / 2; return bar(p[0], p[1], w) + bar(p[1], p[0], w) }
  const strips = pairs.map(p => (isBest(p)
    ? seg(p, S.w[0], "var(--card)") + seg(p, S.w[1], "var(--rwy)") + seg(p, S.w[2], "#fff", ' stroke-dasharray="3 2.5"')
    : seg(p, S.w[3], "var(--card)") + seg(p, S.w[4], best ? "var(--rwy2)" : "var(--rwy)")) + bars(p)).join("")

  // Numéros au bout des pistes, ou à côté du bout si la place est prise (autre piste, numéro, flèche).
  // Sans place libre, celui d'une piste non retenue est omis.
  const wa = m.wdir * Math.PI / 180
  const boxes = best && !big ? [{ x: 43 * Math.sin(wa), y: -43 * Math.cos(wa), w: 4, h: 4 }] : []
  const dots = pairs.flatMap(([a, b]) => Array.from({ length: 41 }, (_, i) => ({ a, x: a.x + (b.x - a.x) * i / 40, y: a.y + (b.y - a.y) * i / 40 })))
  const free = (b, own) => !boxes.some(q => Math.abs(q.x - b.x) < q.w + b.w + 1 && Math.abs(q.y - b.y) < q.h + b.h + 1)
    && !dots.some(q => q.a !== own && Math.abs(q.x - b.x) < b.w + 1.5 && Math.abs(q.y - b.y) < b.h + 1.5)
  const labels = pairs.slice().reverse().map(p => p.map((e, i) => {
    const o = p[1 - i], on = isBest(p), d = Math.hypot(e.x - o.x, e.y - o.y) || 1
    const ux = (e.x - o.x) / d, uy = (e.y - o.y) / d
    const fs = on ? S.on : S.off, w = e.name.length * fs * 0.31, h = fs * 0.38
    const spot = (vx, vy, back, off) => {
      const gap = big && back ? off + w * Math.abs(vx) + h * Math.abs(vy) : off + Math.min(w / (Math.abs(vx) || 1e-6), h / (Math.abs(vy) || 1e-6))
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

function metarCard(m, place, age, chart, rwy = rwySVG(m)) {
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
    </div>${rwy}</div>
    <div class="dec">${xw ? esc(xw.replace("🛬 ", "")) + "<br>" : ""}${num(m.temp)} / point de rosée ${num(m.dewp)}${fog ? " &nbsp;" + fog : ""} &nbsp; ${esc(cloudText(m))}</div>${trendHTML(m)}
    <pre>${esc(m.rawOb)}</pre>
    ${chart}</div>`
}

// ---------- Graphiques agrandis ----------
// Toucher un graphique l'ouvre en grand ; le doigt qui glisse dessus affiche les valeurs de l'heure visée.
// Chaque graphique est redessiné pour l'écran tenu droit (p) et couché (l) ; la page choisit selon l'orientation.
const ZOOMS = (() => {
  const { width, height } = Device.screenSize(), s = Math.min(width, height), l = Math.max(width, height)
  const size = (id, w, h) => { const W = Math.max(320, w / 1.3); return { id, W: Math.round(W), H: Math.round(h * W / w), full: (id === "p" ? s : l) - 24 } }
  return [size("p", s - 24, Math.min(l * (s < 700 ? 0.58 : 0.72), (s - 24) * 1.4)), size("l", (l - 24) * 0.68, s - 110)]
})()
// Limites du tracé, lues par la page pour convertir la position du doigt en heure
const plotData = (t0, t1, l, r, y0, y1) => `data-plot="${[t0, t1, l, r, y0, y1].map(v => Math.round(v * 10) / 10).join(",")}"`
function zoomBox(key, draw) {
  const svg = draw()
  if (!svg.startsWith("<svg")) return svg
  return `<div class="zoom" data-k="${key}" role="button" tabindex="0" aria-label="Agrandir le graphique">${svg}${ZOOMS.map(z => `<template data-o="${z.id}">${draw(z)}</template>`).join("")}</div>`
}
// Valeurs de la page agrandie : une liste { t, h, n } par bulletin (h absent : identique au précédent ; n : début du titre, s'il ne suit pas la règle)
function zoomData(key, title, kind, list) {
  let last = null
  const s = list.map(({ t, h, n }) => { const o = h === last ? { t, n } : { t, h, n }; last = h; return o })
  return `<script type="application/json" id="z-${key}">${JSON.stringify({ title, kind, now: Date.now() / 1000, s }).replace(/</g, "\\u003c")}</script>`
}
function zoomCat(x, cat, t) {
  const night = nightRanges(x.lat, x.lon, t, t + 1).length > 0
  return `<span class="b" style="background:${(night ? HEX_NIGHT : HEX)[cat] || HEX["?"]};color:${night ? "#fff" : "#000"}">${cat}</span>`
}
const zoomCells = (wind, vis, ceil, cat) => `<div class="zg">${[["Vent", esc(wind)], ["Visibilité", esc(vis)], ["Plafond", esc(ceil)], ["Catégorie", cat]].map(([l, v]) => `<div><i>${l}</i><b>${v}</b></div>`).join("")}</div>`

// Prévision du TAF à l'instant tt. Même règle que la frise : un BECMG qui dégrade (ou renforce le vent)
// compte dès son début, sinon à sa fin ; tant qu'il est en cours, il est aussi écrit en dessous.
// Rend { st, wind, extra }, ou null hors de la période de validité.
function tafStateAt(t, fc, tt) {
  if ((t.validTimeFrom && tt < t.validTimeFrom) || (t.validTimeTo && tt > t.validTimeTo)) return null
  const isTempo = f => (f.fcstChange === "TEMPO" || f.fcstChange === "PROB" || f.probability) && f.fcstChange !== "FM" && f.fcstChange !== "BECMG"
  const force = w => w ? Math.max(w.wspd, w.wgst || 0) : -1
  let st = {}, wind = null
  const extra = []
  for (const f of fc.filter(f => !isTempo(f) && f.timeFrom <= tt)) {
    const w = windNum(f.wspd) ? f : null
    if (f.fcstChange === "BECMG") {
      const after = merge(st, f), done = becEnd(f) <= tt
      if (!done) extra.push({ f, name: "BECMG", to: becEnd(f), cat: stateCat(after) })
      if (done || CAT_RANK[stateCat(after)] > CAT_RANK[stateCat(st)]) st = after
      if (w && (done || force(w) > force(wind))) wind = w
    } else { st = merge({}, f); wind = w }
  }
  for (const f of fc.filter(f => isTempo(f) && f.timeFrom <= tt && tt < f.timeTo)) {
    const prob = f.probability || (f.fcstChange === "PROB" ? 30 : 0)
    extra.push({ f, name: [prob ? "PROB" + prob : "", f.fcstChange === "TEMPO" ? "TEMPO" : ""].filter(Boolean).join(" "), to: f.timeTo, cat: stateCat(merge(st, f)) })
  }
  return { st, wind, extra }
}
// Périodes du TAF dans l'ordre. La NOAA laisse visib vide quand la période ne parle pas de visibilité : celle d'avant reste valable
const tafPeriods = t => (t.fcsts || []).map(f => f.visib === "" ? { ...f, visib: null } : f).sort((a, b) => a.timeFrom - b.timeFrom)
function tafAt(t, fc, tt) {
  const now = tafStateAt(t, fc, tt)
  if (!now) return "<p>Hors de la période de validité du TAF.</p>"
  const { st, wind, extra } = now
  const ceil = s => { const c = ceilingFt(s); return c === null ? "Aucun" : c + " ft" }
  const lines = extra.map(({ f, name, to, cat }) => {
    const own = merge({}, f)
    const what = [windNum(f.wspd) ? windText(f) : "", own.visib !== undefined ? "visibilité " + visText(own) : "",
      own.clouds || own.vertVis ? (ceilingFt(own) === null ? "pas de plafond" : "plafond " + ceil(own)) : "", f.wxString || ""].filter(Boolean).join(" · ")
    return `<div class="tr"><b>${name}</b> de ${zulu(new Date(f.timeFrom * 1000))} à ${zulu(new Date(to * 1000))} ${zoomCat(t, cat, tt)}<br>${esc(what)}</div>`
  }).join("")
  return zoomCells(wind ? windText(wind) : "–", visText(st), ceil(st), zoomCat(t, stateCat(st), tt)) + lines
}
function tafCharts(t, i) {
  const key = "t" + i, charts = zoomBox(key, z => tafCeilSVG(t, z)) + zoomBox(key, z => tafWindSVG(t, z))
  if (!charts) return ""
  const fc = tafPeriods(t)
  const t0 = Math.floor(Date.now() / 3600000) * 3600, list = []
  for (let tt = t0; tt <= t0 + CEIL_H * 3600; tt += 600) list.push({ t: tt, h: tafAt(t, fc, tt) })
  return charts + zoomData(key, "TAF " + t.icaoId, "taf", list)
}

// ---------- Pistes agrandies ----------
// Toucher le schéma des pistes l'ouvre en grand, avec le vent sur chaque sens de piste et un curseur d'heure :
// relevés METAR jusqu'à maintenant, puis TAF du même terrain, sinon tendance du dernier METAR.
const windForce = w => Math.max(w.wspd, w.wgst || 0)
const isWind = w => !!w && windNum(w.wspd) && (w.wspd === 0 || w.wdir === "VRB" || windNum(w.wdir))

// Une seule piste par orientation, croisées au centre aux bons caps : quand les positions ne sont pas toutes connues
function crossedRunways(ends, best) {
  const num = e => parseInt(e.name), done = new Set(), out = [], r = Math.PI / 180
  for (const e of ends.slice().sort((a, b) => (b.name === best) - (a.name === best))) {
    if (done.has(num(e) % 18)) continue
    done.add(num(e) % 18)
    const o = ends.find(o => num(o) !== num(e) && num(o) % 18 === num(e) % 18) || { name: "" }
    const x = -Math.sin(e.hdg * r), y = -Math.cos(e.hdg * r)
    out.push({ ...e, x, y }, { ...o, x: -x, y: -y })
  }
  return out
}

// Grand schéma, nord en haut. w : vent affiché ; peak : TEMPO, PROB ou BECMG le plus fort, en pointillés s'il vient d'ailleurs
function rwyBigSVG(m, w, peak, sector) {
  const ends = m._rwys, best = (crosswind({ _rwys: ends, ...w }) || {}).rwy, RING = 44, r = Math.PI / 180
  const placed = ends.every(e => typeof e.x === "number")
  const plan = rwyPlan({ _rwys: placed ? ends : crossedRunways(ends, best) }, best, true)
  const pt = (d, q = RING) => `${(q * Math.sin(d * r)).toFixed(1)} ${(-q * Math.cos(d * r)).toFixed(1)}`
  const gap = (a, b) => Math.abs((a - b + 540) % 360 - 180)
  let ring = `<circle r="${RING}" fill="none" stroke="var(--line)" stroke-width=".5"/>`
  for (let d = 0; d < 360; d += 30) ring += `<path d="M${pt(d)}L${pt(d, d % 90 ? 42.2 : 41)}" stroke="var(--sub)" stroke-width=".5"/>`
  const from = [w, peak].filter(x => x && x.wspd && windNum(x.wdir)).map(x => x.wdir)
  for (const [d, n] of [[0, "N"], [90, "E"], [180, "S"], [270, "O"]]) {
    if (from.some(f => gap(f, d) < 11)) continue           // place prise par une flèche
    ring += `<text x="${(49.5 * Math.sin(d * r)).toFixed(1)}" y="${(1.7 - 49.5 * Math.cos(d * r)).toFixed(1)}" text-anchor="middle" font-size="4.8" font-weight="600" fill="var(--sub)">${n}</text>`
  }
  // Comme sur le petit schéma, la flèche s'allonge et s'épaissit avec la force du vent
  const arrow = (x, dash) => {
    const k = Math.max(0, Math.min(1, (x.wspd - 5) / 25)), f = v => v.toFixed(1), tip = -42.5, h = 3 + 1.4 * k, end = f(tip - 6.5 - 7.5 * k)
    const head = `M${f(-h)} ${f(tip - h)}L0 ${tip}L${f(h)} ${f(tip - h)}`, sw = f(1.7 + 1.1 * k)
    return `<g transform="rotate(${x.wdir})" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M0 ${end}V${tip}${head}" stroke="var(--card)" stroke-width="${f(3.2 + 1.1 * k)}"/><g stroke="var(--wind)" stroke-width="${dash ? 1.3 : sw}"><path d="M0 ${end}V${dash ? tip - 5 : tip}"${dash ? ' stroke-dasharray=".1 2.7"' : ""}/><path d="${head}"/></g></g>`
  }
  let wind = ""
  if (w.wspd && w.wdir === "VRB") wind += `<circle r="${RING}" fill="none" stroke="var(--wind)" stroke-width="2" stroke-dasharray="5 4.21"/>`
  if (sector) wind += `<path d="M${pt(sector.from)}A${RING} ${RING} 0 ${(sector.to - sector.from + 360) % 360 > 180 ? 1 : 0} 1 ${pt(sector.to)}" fill="none" stroke="var(--wind)" stroke-width="3" opacity=".45"/>`
  if (peak && peak.wspd && windNum(peak.wdir) && !(windNum(w.wdir) && w.wspd && gap(peak.wdir, w.wdir) < 5)) wind += arrow(peak, true)
  if (w.wspd && windNum(w.wdir)) wind += arrow(w)
  return `<svg viewBox="-60 -56 120 112" role="img" aria-label="${best ? `Piste la plus favorable : ${best}` : "Schéma des pistes"}">${ring}${plan || ""}${wind}</svg>`
}

// Tableau : vent dans l'axe et de travers pour chaque sens de piste. top : vent le plus fort de l'heure, en orange ;
// room : garde sa ligne même vide, pour que rien ne bouge sous le doigt
function rwyTable(m, rows, w, top, room) {
  const best = (crosswind({ _rwys: m._rwys, ...w }) || {}).rwy, r = Math.PI / 180
  const cells = (x, spd, hdg, unit) => {
    if (!isWind(x)) return ["–", "–"]
    if (x.wspd === 0 && !x.wgst) return ["calme", "calme"]
    if (x.wdir === "VRB" || !windNum(x.wdir)) return ["variable", `jusqu'à ${spd}${unit}`]
    const a = (x.wdir - hdg) * r, h = Math.round(spd * Math.cos(a)), c = Math.round(spd * Math.sin(a))
    return [`${h >= 0 ? "face" : "arrière"} ${Math.abs(h)}${unit}`, `${Math.abs(c)}${unit}${c ? c > 0 ? " droite" : " gauche" : ""}`]
  }
  const line = e => {
    const a = cells(w, w.wspd, e.hdg, " kt"), b = top ? cells(top, windForce(top), e.hdg, "") : ["", ""]
    const em = t => room ? `<em>${t || "&nbsp;"}</em>` : ""
    const info = [e.len ? e.len + " m" : "", e.srf || ""].filter(Boolean).join(" · ")
    // Longueur utilisable à l'atterrissage publiée (LDA), seulement si elle diffère ; à défaut, le seuil décalé. 0 : pas d'atterrissage dans ce sens
    const land = e.lda === 0 ? "pas d'atterrissage" : e.lda && e.lda !== e.len ? `LDA ${e.lda} m` : e.dthr && !e.lda ? `seuil décalé ${e.dthr} m` : ""
    return `<div class="rl${e.name === best ? " on" : ""}"><div><b>${esc(e.name)}</b><small>${esc(info)}${land ? `${info ? "<br>" : ""}<b>${land}</b>` : ""}</small></div><div><span>${a[0]}</span>${em(b[0])}</div><div><span>${a[1]}</span>${em(b[1])}</div></div>`
  }
  const lda = m._rwys.some(e => e.lda && e.lda !== e.len), sia = (m._rwys.find(e => e.sia) || {}).sia
  const notes = [lda ? "LDA : longueur utilisable à l'atterrissage" : "", sia ? `Pistes : SIA, ${sia.split("-").reverse().join("/")}` : ""].filter(Boolean).join(" · ")
  return `<div class="rt"><div class="rl th"><div>Piste</div><div>Dans l'axe</div><div>Travers</div></div>${rows.map(line).join("")}${notes ? `<p class="ld">${esc(notes)}</p>` : ""}${room ? `<p>${top ? `En orange : ${esc(top.name)}` : "&nbsp;"}</p>` : ""}</div>`
}

// Curseur d'heure : vent relevé en trait plein, prévu en pointillés, hachures = jusqu'au plus fort des TEMPO, PROB ou rafales prévues
function rwyTimeSVG(list, now, id, z) {
  const W = Math.round(Math.max(320, z.full / 1.3)), L = 20, R = 14, y0 = 6, yb = 46, t0 = list[0].t, t1 = Math.max(list[list.length - 1].t, now + 600)
  const X = t => L + (t - t0) / (t1 - t0) * (W - L - R), max = Math.max(20, ...list.map(o => Math.max(isWind(o.w) ? o.w.wspd : 0, o.top ? windForce(o.top) : 0)))
  const Y = v => yb - v / max * (yb - y0), f = v => v.toFixed(1), past = list.filter(o => o.t <= now), next = list.filter(o => o.t > now)
  const path = l => l.filter(o => isWind(o.w) && !o.trend).map(o => `${f(X(o.t))},${f(Y(o.w.wspd))}`).join(" ")
  const lastObs = past.filter(o => isWind(o.w)).pop(), low = o => o.trend ? (lastObs ? lastObs.w.wspd : 0) : o.w.wspd
  let hatch = ""
  next.forEach((o, i) => {
    if (!o.top || windForce(o.top) <= low(o)) return
    const a = X(i ? o.t : now), b = X(next[i + 1] ? next[i + 1].t : o.t)
    hatch += `<rect x="${f(a)}" y="${f(Y(windForce(o.top)))}" width="${f(b - a)}" height="${f(Y(low(o)) - Y(windForce(o.top)))}" fill="url(#rh-${id}${z.id})"/>`
  })
  const gusts = past.filter(o => isWind(o.w) && o.w.wgst).map(o => `<circle cx="${f(X(o.t))}" cy="${f(Y(o.w.wgst))}" r="1.6" fill="var(--wind)"/>`).join("")
  const step = (t1 - t0 > 10 * 3600 ? 3 : t1 - t0 > 5 * 3600 ? 2 : 1) * 3600
  let ticks = ""
  for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) ticks += `<text x="${f(X(t))}" y="59" text-anchor="middle" class="ax">${String(new Date(t * 1000).getUTCHours()).padStart(2, "0")}Z</text>`
  return `<svg class="hist" viewBox="0 0 ${W} 62" ${plotData(t0, t1, L, W - R, 3, yb)} role="img" aria-label="Curseur d'heure">
    <defs><pattern id="rh-${id}${z.id}" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line y2="4" stroke="var(--wind)" stroke-width="1.6"/></pattern></defs>
    <rect x="${L}" y="3" width="${f(X(now) - L)}" height="${yb - 3}" fill="var(--sub)" opacity=".13"/>${hatch}
    <line x1="${L}" x2="${W - R}" y1="${yb}" y2="${yb}" stroke="var(--line)" stroke-width="1"/>
    <polyline points="${path(past)}" fill="none" stroke="var(--fg)" stroke-width="1.5" stroke-linejoin="round"/>
    <polyline points="${path(next)}" fill="none" stroke="var(--fg)" stroke-width="1.5" stroke-dasharray="3 3"/>${gusts}${ticks}</svg>`
}

// Schéma de la carte, à toucher pour l'agrandir. tafs : pour trouver celui du même terrain
function rwyZoom(m, i, tafs) {
  const small = rwySVG(m), ends = m._rwys || []
  if (!small) return ""
  const now = Date.now() / 1000, hz = t => zulu(new Date(t * 1000)), key = "r" + i
  const extra = (name, x, from, to, t) => ({ name, wdir: x.wdir, wspd: x.wspd, wgst: x.wgst, when: from > t ? `de ${hz(from)} à ${hz(to)}` : `${name.startsWith("BECMG") ? "d'ici" : "jusqu'à"} ${hz(to)}` })
  const trends = windTrends(m)
  const trendAt = (t, src) => trends.filter(x => t <= x.to && (t >= x.from || t === m.obsTime)).map(x => extra(x.type + src, x, x.from, x.to, t))
  const hist = (m._hist && m._hist.length ? m._hist : [{ t: m.obsTime, wdir: m.wdir, wspd: m.wspd, wgst: m.wgst, sec: windSector(m) }])
    .filter(h => h.t === m.obsTime || h.t >= now - HIST_H * 3600)
  const list = hist.map(h => ({ t: h.t, w: h, sec: h.sec, extras: h.t === m.obsTime ? trendAt(h.t, "") : [] }))
  // Après maintenant : le TAF du terrain, avec la tendance du dernier METAR tant qu'elle court
  const taf = tafs.find(t => t.icaoId === m.icaoId), fc = taf ? tafPeriods(taf) : [], first = Math.floor(now / 600) * 600 + 600
  for (let t = first; t <= now + CEIL_H * 3600; t += 600) {
    const s = taf && tafStateAt(taf, fc, t)
    if (s && isWind(s.wind)) {
      const own = s.extra.filter(e => isWind(e.f)).map(e => extra(e.name, e.f, e.f.timeFrom, e.to, t))
      const seen = own.map(windText)
      list.push({ t, w: s.wind, n: "Prévision à ", extras: own.concat(trendAt(t, " du METAR").filter(x => !seen.includes(windText(x)))) })
    } else {
      const on = trendAt(t, "").sort((a, b) => windForce(b) - windForce(a))
      if (on.length) list.push({ t, w: on[0], extras: on, trend: true })
    }
  }
  for (const o of list) {
    // Vent le plus fort de l'heure : rafales du vent affiché, ou TEMPO, PROB, BECMG
    const all = o.extras.map(x => ({ ...x, name: `${x.name} ${windText(x)}${x.wgst ? ", au plus fort des rafales" : ""}` }))
    if (isWind(o.w) && o.w.wgst && !o.trend) all.unshift({ ...o.w, name: `rafales à ${o.w.wgst} kt` })
    const top = all.sort((a, b) => windForce(b) - windForce(a))[0]
    const more = top && (!isWind(o.w) || windForce(top) > o.w.wspd || (windNum(top.wdir) && top.wspd && top.wdir !== o.w.wdir))
    if (more) o.top = top
  }
  list.sort((a, b) => a.t - b.t)
  const room = list.some(o => o.top)
  // Ordre du tableau fixé à l'ouverture : la meilleure piste du dernier relevé, son autre sens, puis les suivantes
  const best = (crosswind(m) || {}).rwy, pairs = []
  for (let k = 0; k < ends.length; k += 2) pairs.push(ends.slice(k, k + 2).sort((a, b) => (b.name === best) - (a.name === best)))
  const rows = pairs.sort((a, b) => (b[0].name === best) - (a[0].name === best)).flat()
  const items = list.map(o => {
    const lines = o.extras.map(x => `<div>${esc(x.name)} ${esc(windText(x))} <small>${x.when}</small></div>`).join("")
    const strongest = o.extras.slice().sort((a, b) => windForce(b) - windForce(a))[0]
    return { t: o.t, n: o.n, h: `<div class="rc"><b>${esc(windText(o.w))}</b><div class="rx">${lines}</div></div><div class="rs">${rwyBigSVG(m, o.w, strongest, isWind(o.w) && windNum(o.w.wdir) ? o.sec : null)}</div>${rwyTable(m, rows, o.w, o.top, room)}` }
  })
  const slider = ZOOMS.map(z => `<template data-o="${z.id}">${rwyTimeSVG(list, now, m.icaoId, z)}</template>`).join("")
  return `<div class="zoom rz" data-k="${key}" role="button" tabindex="0" aria-label="Agrandir le schéma des pistes">${small}${slider}</div>` + zoomData(key, "Pistes " + m.icaoId, "rwy", items)
}

// ---------- NOTAM et TEMSI (SOFIA-Briefing) ----------
const SOFIA = "https://sofia-briefing.aviation-civile.gouv.fr/sofia"
const METEO_FRANCE = "https://aviation.meteo.fr"
const decodeHTML = s => s.replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")

// Même requête que les pages de SOFIA. La réponse est du JSON placé dans une page HTML.
async function sofia(params, cookie) {
  const req = new Request(SOFIA)
  req.method = "POST"
  req.timeoutInterval = 15
  req.headers = { "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8", "X-Requested-With": "XMLHttpRequest", ...(cookie ? { Cookie: cookie } : {}) }
  req.body = params.map(p => p.map(encodeURIComponent).join("=")).join("&")
  const page = await req.loadString()
  const status = /id="Status">(\d+)</.exec(page), msg = /id="Message">([\s\S]*?)<\/div>/.exec(page)
  if (!status || status[1] !== "200" || !msg) throw new Error("SOFIA : réponse " + (status ? status[1] : "illisible"))
  return JSON.parse(decodeHTML(msg[1]))
}

// Les NOTAM demandent un cookie de session, donné par n'importe quelle page de SOFIA.
// HEAD d'abord : la page entière pèse plus de 1 Mo.
async function sofiaCookie() {
  for (const method of ["HEAD", "GET"]) {
    const req = new Request(SOFIA + "/pages/prepavol.html")
    req.method = method
    req.timeoutInterval = 12
    try { await req.loadString() } catch (e) { if (!req.response) continue }
    const cookies = ((req.response && req.response.cookies) || []).filter(c => c.name && c.value)
    if (cookies.some(c => c.name === "JSESSIONID")) return cookies.map(c => `${c.name}=${c.value}`).join("; ")
  }
  return "" // iOS a pu garder le cookie de lui-même : la requête est tentée quand même
}

// NOTAM en vigueur ou à venir dans les 24 h. Résultat : { LFTH: [...] }.
// Un terrain absent de la réponse n'est PAS un terrain sans NOTAM : il est absent du résultat, et signalé comme tel.
async function getNotams(ids) {
  const cookie = await sofiaCookie()
  const from = new Date(Date.now() + 60000).toISOString().slice(0, 17) + "00Z" // SOFIA refuse une heure déjà passée
  const d = await sofia([[":operation", "postAeroPibRequest"], ["valid_from", from], ["duration", "2400"], ["traffic", "VI"],
    ["uuid", ""], ["isFromSofia", "true"], ...ids.map(i => ["aero[]", i])], cookie)
  if (!d.listnotams || !Array.isArray(d.listnotams.AD)) throw new Error("SOFIA : réponse sans liste de NOTAM")
  const out = {}
  for (const ad of d.listnotams.AD) {
    const seen = new Set(), list = []
    for (const n of Object.values(ad).filter(Array.isArray).flat()) {
      if (!n || !(n.itemE || (n.multiLanguage && n.multiLanguage.itemE)) || seen.has(n.id)) continue
      seen.add(n.id)
      const q = n.qLine || {}
      list.push({ ref: `${n.series || ""}${String(n.number || "").padStart(4, "0")}/${n.year || ""}`, sub: q.code23 || "", cond: q.code45 || "",
        from: n.startValidity, to: n.endValidity, sched: n.itemD || "", fr: !!(n.multiLanguage && n.multiLanguage.itemE), text: (n.multiLanguage && n.multiLanguage.itemE) || n.itemE })
    }
    out[ad.code] = list.sort((a, b) => notamRank(a) - notamRank(b))
  }
  // SNOWTAM : texte brut, rattaché au terrain qu'il cite
  for (const s of d.snowtams || []) {
    const raw = typeof s === "string" ? s : JSON.stringify(s)
    for (const id of ids) if (out[id] && raw.includes(id)) out[id].unshift({ ref: "SNOWTAM", sub: "", cond: "", text: (s && (s.itemE || s.text || s.message)) || raw, fr: true })
  }
  return out
}
// Code Q du NOTAM : FALC = aérodrome fermé, MRLC = piste fermée
const closedAd = n => n.cond === "LC" && ["FA", "MR"].includes(n.sub)
const notamRank = n => closedAd(n) ? 0 : ["LC", "AU", "AS", "LT"].includes(n.cond) ? 1 : 2
function notamTag(n) {
  if (closedAd(n)) return n.sub === "FA" ? "Aérodrome fermé" : "Piste fermée"
  return { LC: "Fermé", AU: "Indisponible", AS: "Hors service", LT: "Restriction", AH: "Horaires" }[n.cond] || ""
}
// SOFIA coupe les lignes vers 70 caractères : une ligne longue est recollée à la suivante, sauf devant une liste
function unwrap(s) {
  const out = []
  let long = false
  for (const l of String(s).split("\n").map(l => l.trimEnd())) {
    if (long && l && !/^\s*[-*•]/.test(l)) out[out.length - 1] += " " + l.trim()
    else out.push(l)
    long = l.length >= 55
  }
  return out.join("\n")
}
function notamDates(n) {
  if (!n.from) return ""
  const f = s => { const d = new Date(s); return isNaN(d) ? esc(s) : `${two(d.getUTCDate())}/${two(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${zulu(d)}` }
  return `du ${f(n.from)} ${n.to === "PERM" ? "· permanent" : n.to ? "au " + f(n.to) : ""}`
}

// Cartes TEMSI France disponibles : [{ h: "09 UTC", link }]. Le lien, donné par SOFIA, ouvre la carte chez Météo-France.
// Même chose pour les WINTEM (vent et température du FL020 au FL100).
// Les cartes ne sont pas recopiées dans le bulletin : les conditions d'AEROWEB l'interdisent.
async function getCharts(kind) {
  const d = await sofia([[":operation", kind === "temsi" ? "postTemsi" : "postWintem"], ["zone", "FRANCE"], ...(kind === "wintem" ? [["level", "100"]] : [])])
  return (d.zones || []).flatMap(z => z[kind] || []).filter(t => String(t.link).startsWith("/"))
    .map(t => ({ h: t.deadline || "", date: t.date || "", link: METEO_FRANCE + t.link }))
}

// ---------- Vent et température en altitude (Open-Meteo) ----------
// Modèles de Météo-France (AROME, puis ARPEGE hors de sa zone ou de sa durée), lus par niveau de pression puis ramenés aux altitudes voulues. Demandés pour le terrain, jamais pour ta position.
const ALTS = [2000, 5000, 10000]                                      // ft au-dessus de la mer
const LEVELS = [1000, 950, 925, 900, 850, 800, 750, 700, 650, 600]    // hPa, jusqu'à environ 14 000 ft
async function getAloft(m) {
  const vars = LEVELS.flatMap(l => ["temperature", "wind_speed", "wind_direction", "geopotential_height"].map(v => `${v}_${l}hPa`))
  const req = new Request(`https://api.open-meteo.com/v1/forecast?latitude=${m.lat.toFixed(2)}&longitude=${m.lon.toFixed(2)}&hourly=${vars.join(",")}&models=meteofrance_seamless&wind_speed_unit=kn&timeformat=unixtime&forecast_hours=${FRISE_H + 1}`)
  req.timeoutInterval = 15
  const h = (await req.loadJSON()).hourly // en cas de refus (trop de demandes) : { error, reason }
  if (!h || !Array.isArray(h.time)) throw new Error("Open-Meteo : réponse sans données")
  const rad = Math.PI / 180, ground = typeof m.elev === "number" ? m.elev : 0
  const hours = h.time.map((t, i) => {
    const pts = LEVELS.map(l => ({ z: h[`geopotential_height_${l}hPa`][i], t: h[`temperature_${l}hPa`][i], s: h[`wind_speed_${l}hPa`][i], d: h[`wind_direction_${l}hPa`][i] }))
      .filter(p => [p.z, p.t, p.s, p.d].every(windNum) && p.z >= ground).sort((a, b) => a.z - b.z) // sous le sol, le modèle invente
    const at = ft => {
      const z = ft / 3.28084, k = pts.findIndex(p => p.z >= z)
      if (k < 1 || z < ground + 150) return null
      const a = pts[k - 1], b = pts[k], f = (z - a.z) / (b.z - a.z), mix = (p, q) => p + (q - p) * f
      const u = mix(a.s * Math.sin(a.d * rad), b.s * Math.sin(b.d * rad)), v = mix(a.s * Math.cos(a.d * rad), b.s * Math.cos(b.d * rad))
      return { dir: (Math.round(Math.atan2(u, v) / rad / 10) * 10 + 360) % 360 || 360, spd: Math.round(Math.hypot(u, v)), temp: Math.round(mix(a.t, b.t)) }
    }
    // Passages de 0 °C, du bas vers le haut : plusieurs en cas d'inversion
    const zero = []
    for (let k = 1; k < pts.length; k++) if ((pts[k - 1].t > 0) !== (pts[k].t > 0))
      zero.push(Math.round((pts[k - 1].z + (pts[k].z - pts[k - 1].z) * pts[k - 1].t / (pts[k - 1].t - pts[k].t)) * 3.28084 / 100) * 100)
    return pts.length < 2 ? null : { t, alts: ALTS.map(at), zero, frost: pts[0].t <= 0, top: Math.floor(pts[pts.length - 1].z * 3.28084 / 1000) * 1000 }
  }).filter(Boolean)
  if (!hours.length) throw new Error("Open-Meteo : aucune valeur")
  return hours
}
const ft = n => String(n).replace(/\B(?=(\d{3})+$)/g, " ") + " ft"
function zeroText(h) {
  if (!h.zero.length) return h.frost ? "gel à tous les niveaux" : `au-dessus de ${ft(h.top)}`
  return (h.frost ? "gel dès le sol, puis " : "") + h.zero.map(ft).join(" et ")
}
function aloftCard(d) {
  const m = d.metars[0], now = Date.now() / 1000
  const all = (d.aloft || []).filter(h => h.t > now - 1800), hours = [0, 4, 8].map(i => all[i]).filter(Boolean)
  if (!hours.length) return `<div class="card"><p class="l wn">Vent en altitude non reçu. Regarde la carte WINTEM ci-dessous.</p></div>`
  const cell = x => x ? `<b>${x.spd < 1 ? "Calme" : `${String(x.dir).padStart(3, "0")}° ${x.spd} kt`}</b><i>${x.temp > 0 ? "+" : ""}${x.temp}°</i>` : "<i>trop près du sol</i>"
  return `<div class="card"><table class="wa"><tr><th></th>${hours.map(h => `<th>${hLoc(h.t * 1000)}</th>`).join("")}</tr>
    ${ALTS.map((a, i) => `<tr><th>${ft(a)}</th>${hours.map(h => `<td>${cell(h.alts[i])}</td>`).join("")}</tr>`).reverse().join("")}
    <tr><th>0 °C</th>${hours.map(h => `<td class="z">${zeroText(h)}</td>`).join("")}</tr></table>
    <p class="s">Au-dessus de ${esc(m.icaoId)}, altitudes au-dessus de la mer, heures locales. Prévision des modèles de Météo-France, par <a href="https://open-meteo.com/">Open-Meteo</a>.</p></div>`
}

// ---------- SIGMET ----------
const SIG_KM = 150 // distance maximale de la zone à ta position
const SIG = { TS: "orages", TURB: "turbulence", ICE: "givrage", MTW: "ondes de relief", VA: "cendres volcaniques", TC: "cyclone tropical", DS: "tempête de poussière", SS: "tempête de sable", CONV: "orages" }
const SIG_Q = { SEV: "forte", EMBD: "noyés dans la masse", FRQ: "fréquents", OBSC: "obscurcis", SQL: "en ligne de grains", HVY: "forte" }
function sigName(s) {
  const n = SIG[s.hazard] || s.hazard || "phénomène non précisé", q = SIG_Q[s.qualifier]
  if (!q) return n
  return n + " " + (q !== "forte" ? q : { ICE: "fort", MTW: "fortes" }[s.hazard] || q)
}
// Distance en km d'un point à une zone (0 à l'intérieur), sur un plan local
function zoneKm(loc, ring) {
  const kx = 111.2 * Math.cos(loc.latitude * Math.PI / 180), p = ring.map(c => [(c.lon - loc.longitude) * kx, (c.lat - loc.latitude) * 111.2])
  let inside = false, best = Infinity
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [ax, ay] = p[j], [bx, by] = p[i], dx = bx - ax, dy = by - ay
    if ((ay > 0) !== (by > 0) && 0 < ax + dx * -ay / dy) inside = !inside
    const k = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)))
    best = Math.min(best, Math.hypot(ax + k * dx, ay + k * dy))
  }
  return inside ? 0 : best
}
async function getSigmets(loc) {
  const req = new Request("https://aviationweather.gov/api/data/sigmet?format=json")
  req.timeoutInterval = 20
  const body = await req.loadString()
  if (req.response && req.response.statusCode >= 400) throw new Error("HTTP " + req.response.statusCode)
  const list = body && body.trim() ? JSON.parse(body) : [] // 204 : aucun SIGMET
  if (!Array.isArray(list)) throw new Error("Réponse NOAA illisible")
  const seen = new Set(), out = []
  for (const s of list) {
    const raw = String(s.rawSigmet || ""), key = `${s.firId} ${s.seriesId} ${s.validTimeFrom} ${s.hazard}`
    if (!(s.validTimeTo * 1000 > Date.now()) || /\bCNL SIGMET\b/.test(raw) || seen.has(key)) continue
    const c = Array.isArray(s.coords) ? s.coords : [], rings = (Array.isArray(c[0]) ? c : [c]).filter(r => r.length)
    const km = rings.length ? Math.min(...rings.map(r => zoneKm(loc, r))) : null
    // Zone non décodée : gardée si elle concerne la France, sans distance
    if (km === null ? !/^LF/.test(s.firId || "") : km > SIG_KM) continue
    seen.add(key)
    out.push({ hazard: s.hazard, qualifier: s.qualifier, id: s.seriesId || "", fir: s.firId || "", from: s.validTimeFrom, to: s.validTimeTo, base: s.base, top: s.top, km, raw: raw.replace(/^W\S+ \S+ \d{6}\s*/, "").replace(/\s+/g, " ") })
  }
  return out.sort((a, b) => (a.km === null) - (b.km === null) || a.km - b.km)
}
function sigLevels(s) {
  const f = v => v === 0 ? "sol" : v >= 5000 ? "FL" + String(Math.round(v / 100)).padStart(3, "0") : ft(v)
  if (windNum(s.base) && windNum(s.top)) return s.base === s.top ? f(s.top) : `${s.base === 0 ? "du sol" : "de " + f(s.base)} à ${f(s.top)}`
  return windNum(s.top) ? `sommet ${f(s.top)}` : windNum(s.base) ? `à partir de ${f(s.base)}` : "niveaux non précisés"
}
const sigWhere = s => s.km === null ? "zone à lire dans le texte" : s.km < 1 ? "tu es dans la zone" : `à ${Math.round(s.km)} km`
const sigWhen = s => `${s.from * 1000 > Date.now() ? `de ${dayHour(s.from * 1000)} à` : "jusqu'à"} ${dayHour(s.to * 1000)}`
function sigmetCard(d) {
  if (!d.sigmets) return `<div class="card"><p class="l wn">SIGMET non reçus : ne pas en conclure qu'il n'y en a pas.</p></div>`
  if (!d.sigmets.length) return `<div class="card"><p class="l">Aucun SIGMET en vigueur ou annoncé à moins de ${SIG_KM} km.</p></div>`
  return `<div class="card">${d.sigmets.map(s => `<div class="nm"><p class="nh"><b>${esc(cap1(sigName(s)))}</b><span class="tg">${esc(sigWhere(s))}</span></p>
    <p class="nd">${esc(sigLevels(s))} · ${esc(sigWhen(s))} · ${esc(s.fir)} ${esc(s.id)}</p><pre>${esc(s.raw)}</pre></div>`).join("")}</div>`
}

// ---------- Meilleur créneau de vol ----------
// Entre maintenant et la fin du jour aéronautique (celui de demain s'il est fini), dans la limite du TAF.
// Chaque demi-heure est jugée sur le cas le plus défavorable : TEMPO, PROB et BECMG compris.
const STEP = 1800, BADWX = /TS|FZ|(^|[^Z])FG|SQ|GR|GS/
function flightDay(m) {
  const now = Date.now() / 1000, span = t => { const s = sunTimes(new Date(t * 1000), m.lat, m.lon); return s && [s.rise.getTime() / 1000 - 1800, s.set.getTime() / 1000 + 1800] }
  const a = span(now)
  if (!a) return null
  if (now < a[1] - STEP) return { from: Math.max(a[0], now), to: a[1], tomorrow: false }
  const b = span(now + 86400)
  return b && { from: b[0], to: b[1], tomorrow: true }
}
function bestSlot(m) {
  const t = m._taf, day = flightDay(m)
  if (!t || !day) return null
  const steps = []
  for (let a = Math.ceil(day.from / STEP) * STEP; a + STEP <= day.to; a += STEP) {
    const s = tafStateAt(t, t.fcsts, a + STEP / 2)
    if (!s || stateCat(s.st) === "?") continue
    const cat = [stateCat(s.st), ...s.extra.map(e => e.cat)].reduce((p, q) => CAT_RANK[q] > CAT_RANK[p] ? q : p)
    // Période en cours, et celle d'avant tant que la transition d'un BECMG n'est pas finie
    const main = t.fcsts.filter(f => !f.probability && !["TEMPO", "PROB"].includes(f.fcstChange) && f.timeFrom <= a + STEP), last = main[main.length - 1]
    const groups = [...main.slice(last && last.fcstChange === "BECMG" && becEnd(last) > a ? -2 : -1), ...s.extra.map(e => e.f)]
    const bad = groups.some(f => BADWX.test(f.wxString || "") || (f.clouds || []).some(c => ["CB", "TCU"].includes(c.type)))
    const winds = [s.wind, ...s.extra.map(e => e.f)].filter(isWind)
    // Travers sur la piste la plus favorable, rafales comprises ; vent variable : toute sa force peut être de travers
    const cross = t._other || !(m._rwys || []).length || !winds.length ? null : Math.max(...winds.map(w => {
      const x = crosswind({ _rwys: m._rwys, ...w })
      return x.calm ? 0 : x.vrb ? Math.max(w.wspd, w.wgst || 0) : Math.max(Math.abs(x.cross), x.gcross || 0)
    }))
    steps.push({ a, cat, bad, wind: winds.length ? Math.max(...winds.map(windForce)) : null, cross })
  }
  if (!steps.length) return { none: true, day }
  const top = l => l.length && l.every(v => v !== null) ? Math.round(Math.max(...l)) : null
  const runs = ok => {
    const out = []
    for (const s of steps) {
      if (!ok(s)) continue
      const r = out[out.length - 1]
      if (r && r[r.length - 1].a + STEP === s.a) r.push(s); else out.push([s])
    }
    return out.sort((p, q) => q.length - p.length || top(p.map(s => s.wind)) - top(q.map(s => s.wind)))
  }
  for (const cat of ["VFR", "MVFR"]) {
    const r = runs(s => !s.bad && CAT_RANK[s.cat] <= CAT_RANK[cat])[0]
    if (!r || r.length < 2) continue // moins d'une heure : pas un créneau
    const slot = { cat, day, from: r[0].a, to: r[r.length - 1].a + STEP, wind: top(r.map(s => s.wind)), cross: top(r.map(s => s.cross)) }
    // Long créneau où le vent change nettement : les 2 h les plus calmes
    if (r.length > 6 && slot.wind !== null) {
      const parts = r.slice(0, -3).map((_, i) => r.slice(i, i + 4)).map(p => ({ from: p[0].a, to: p[3].a + STEP, wind: top(p.map(s => s.wind)) }))
      const calm = parts.reduce((p, q) => q.wind < p.wind ? q : p)
      if (slot.wind - calm.wind >= 5) slot.calm = calm
    }
    const last = steps[steps.length - 1].a + STEP
    if (last < day.to - STEP) slot.limit = last // le TAF s'arrête avant la fin du jour
    return slot
  }
  return { day, cat: null, until: steps[steps.length - 1].a + STEP }
}
function slotText(m, short) {
  const s = bestSlot(m)
  if (!s) return ""
  const when = s.day.tomorrow ? "demain, " : "", h = t => hLoc(t * 1000)
  if (s.none) return short ? "" : `${when}le TAF ne couvre pas les heures de jour`
  if (!s.cat) return `${when}aucun créneau VFR ni MVFR prévu${s.until < s.day.to - STEP ? ` jusqu'à ${h(s.until)}` : ""}`
  const wind = s.cross !== null ? `travers max ${s.cross} kt` : s.wind !== null ? `vent max ${s.wind} kt` : ""
  const base = `${when}${s.cat} de ${h(s.from)} à ${h(s.to)}${wind ? `, ${wind}` : ""}`
  if (short) return base + (s.calm ? `, plus calme de ${h(s.calm.from)} à ${h(s.calm.to)}` : "")
  return base + (s.cross !== null ? `, vent max ${s.wind} kt` : "")
    + (s.calm ? `. Le plus calme : de ${h(s.calm.from)} à ${h(s.calm.to)} (${s.calm.wind} kt)` : "")
    + (s.limit ? `. Le TAF s'arrête à ${h(s.limit)}` : "")
}
// Réserves à lire avec le créneau
function slotNotes(d) {
  const m = d.metars[0], s = bestSlot(m), cat = flightCat(m), out = []
  if (!s || !s.cat) return out
  if (s.from * 1000 - Date.now() < 3600000 && CAT_RANK[cat] > CAT_RANK[s.cat]) out.push(`Le METAR est encore ${cat} : attends qu'il s'améliore.`)
  if (((d.notams && d.notams[m.icaoId]) || []).some(closedAd)) out.push("Travers calculé sans tenir compte du NOTAM de fermeture.")
  return out
}

// ---------- Données du bulletin ----------
const CACHE = P("metar_bulletin.json")
const two = n => String(n).padStart(2, "0")
const hLoc = t => { const d = new Date(t); return two(d.getHours()) + "h" + (d.getMinutes() ? two(d.getMinutes()) : "") }
const dayHour = t => { const d = new Date(t), today = new Date().toDateString() === d.toDateString(); return `${today ? "" : `${two(d.getDate())}/${two(d.getMonth() + 1)} à `}${hLoc(d)}` }
const wait = ms => new Promise(r => Timer.schedule(ms, false, r))

// Position, avec une limite de temps : iPhone verrouillé, iOS peut la refuser ou ne jamais répondre
async function position() {
  const path = P("metar_last_location.json")
  let savedAt = null
  try { if (fm.fileExists(path)) savedAt = fm.modificationDate(path).getTime() } catch (e) {}
  const loc = await Promise.race([getLocation(), wait(10000).then(() => null)])
  if (loc) return { loc, old: LOC_STATE === "saved" ? savedAt : null }
  LOC_STATE = "saved"
  if (!savedAt) { LOC_STATE = "none"; throw new Error("Position indisponible") }
  return { loc: JSON.parse(fm.readString(path)), old: savedAt }
}

const cleanTaf = t => { t.fcsts = tafPeriods(t); return t }
const adName = s => String(s || "").replace(/\s+(International\s+)?(Airport|Airfield|Air Base|Aerodrome)\b/gi, "").trim()

async function getData() {
  try {
    const { loc, old } = await position()
    const [metars, nearTafs, terrains] = await Promise.all([nearest("metar", loc, LIST_N), nearest("taf", loc, 1), getTerrains()])
    if (!metars.length) throw new Error("Aucun METAR à proximité")
    const ids = metars.map(m => m.icaoId)
    // La recherche par zone de la NOAA a parfois un METAR de retard sur la recherche par code : on garde le plus récent
    const latest = await loadJSON(`https://aviationweather.gov/api/data/metar?ids=${ids.join(",")}&format=json&hours=3`).catch(() => [])
    for (const m of metars) {
      const last = latest.filter(x => x.icaoId === m.icaoId && x.rawOb && x.obsTime > m.obsTime).sort((p, q) => q.obsTime - p.obsTime)[0]
      if (last) Object.assign(m, { fltCat: undefined, wgst: undefined, vertVis: undefined, clouds: [] }, last)
    }
    // Terrain le plus proche, avec ou sans METAR : ses NOTAM comptent aussi
    const ad = Object.entries(terrains).filter(([, t]) => t && typeof t.lat === "number")
      .map(([id, t]) => ({ id, name: adName(t.nom), km: distKm(loc.latitude, loc.longitude, t.lat, t.lon) })).sort((a, b) => a.km - b.km)[0]
    const places = [{ id: ids[0], name: adName(shortName(metars[0])), km: metars[0]._d }]
    if (ad && ad.id !== ids[0] && ad.km < metars[0]._d) places.unshift(ad)

    const [tafs, notams, temsi, wintem, aloft, sigmets] = await Promise.all([
      loadJSON(`https://aviationweather.gov/api/data/taf?ids=${ids.join(",")}&format=json`).catch(() => null),
      getNotams(places.map(p => p.id)).catch(() => null),
      getCharts("temsi").catch(() => null),
      getCharts("wintem").catch(() => null),
      getAloft(metars[0]).catch(() => null),
      getSigmets(loc).catch(() => null),
      ...metars.map(async m => { m._rwys = await getRunways(m.icaoId) }),
      config.runsInApp ? attachHistory(metars) : null // relevés passés, pour le curseur des pistes agrandies
    ])
    for (const m of metars) {
      const own = (tafs || []).filter(t => t.icaoId === m.icaoId && t.rawTAF).sort((a, b) => Date.parse(b.issueTime) - Date.parse(a.issueTime))[0]
      m._taf = own ? cleanTaf(own) : null
    }
    // Terrain sans TAF : celui du terrain le plus proche qui en a un
    const near = nearTafs[0]
    if (!metars[0]._taf && near) metars[0]._taf = cleanTaf({ ...near, _other: near.icaoId !== ids[0] })
    const data = { metars, places, notams, temsi, wintem, aloft, sigmets, old, ts: Date.now() }
    try { fm.writeString(CACHE, JSON.stringify(data)) } catch (e) {}
    return { ...data, stale: false }
  } catch (e) {
    const f = failReason(e)
    try { if (fm.fileExists(CACHE)) return { ...JSON.parse(fm.readString(CACHE)), stale: true, ...f } } catch (x) {}
    return { metars: [], places: [], notams: null, temsi: null, stale: true, ...f }
  }
}

// ---------- Synthèse en français ----------
// Tendance des FRISE_H prochaines heures d'après le TAF : phrases courtes, heures locales
function outlook(t) {
  const tl = tafTimeline(t), known = tl.filter(h => h.base !== "?")
  if (!known.length) return []
  const out = [], end = known[known.length - 1].time.getTime() + 3600000
  let cur = known[0].base
  const first = known[0].time.getTime() > Date.now() ? ` à partir de ${hLoc(known[0].time)}` : ""
  const changes = []
  for (const h of known) if (h.base !== cur) {
    changes.push(`${CAT_RANK[h.base] > CAT_RANK[cur] ? "dégradation" : "amélioration"} ${h.base} vers ${hLoc(h.time)}`)
    cur = h.base
  }
  out.push(changes.length ? `${known[0].base} prévu${first}, puis ${changes.join(", puis ")}` : `${cur} prévu${first} jusqu'à ${hLoc(end)}`)
  // Passages TEMPO / PROB : heures qui se suivent avec la même catégorie
  const runs = []
  for (const h of known) {
    const last = runs[runs.length - 1], s = h.time.getTime()
    if (h.tempo && last && last.cat === h.tempo && last.to === s) last.to = s + 3600000
    else if (h.tempo) runs.push({ cat: h.tempo, from: s, to: s + 3600000 })
  }
  if (runs.length) out.push("Par moments " + runs.map(r => `${r.cat} de ${hLoc(Math.max(r.from, Math.floor(Date.now() / 3600000) * 3600000))} à ${hLoc(r.to)}`).join(", "))
  return out
}

// Vent le plus fort annoncé par le TAF, TEMPO et PROB compris
function peakWind(t) {
  const start = Math.max(Math.floor(Date.now() / 3600000) * 3600, t.validTimeFrom || 0)
  let best = null
  for (let i = 0; i < FRISE_H * 2; i++) {
    const tt = start + i * 1800 + 900, s = tafStateAt(t, t.fcsts, tt)
    if (!s) continue
    for (const { w, name } of [{ w: s.wind, name: "" }, ...s.extra.filter(x => windNum(x.f.wspd)).map(x => ({ w: x.f, name: x.name }))]) {
      if (!w || !windNum(w.wspd)) continue
      const force = Math.max(w.wspd, w.wgst || 0)
      if (!best || force > best.force) best = { force, w, name, from: Math.max(w.timeFrom, start) * 1000 }
    }
  }
  return best && best.force > 0 ? best : null
}

const WX = [[/TS/, "orages"], [/FZ(RA|DZ)/, "précipitations verglaçantes"], [/FZFG/, "brouillard givrant"], [/(^|[^Z])FG/, "brouillard"], [/SN|SG/, "neige"], [/GR|GS/, "grêle ou grésil"], [/SQ/, "grains"]]
const wxNames = s => WX.filter(([re]) => re.test(s)).map(([, n]) => n)
// Le temps présent seulement : ni le code du terrain, ni les nuages
const obsWx = m => obsPart(m).split(/\s+/).filter(g => /^(\+|-|VC)?(MI|BC|PR|DR|BL|SH|TS|FZ)?(DZ|RA|SN|SG|PL|GR|GS|UP|BR|FG|SQ|FC|TS){0,3}$/.test(g) && g).join(" ")

// Points d'attention : [{ s: texte, k: court (notification) }], du plus important au moins important
function alerts(d) {
  const m = d.metars[0], t = m._taf, out = []
  const add = (s, k = s) => out.push({ s, k })
  for (const p of d.places) for (const n of (d.notams && d.notams[p.id]) || []) if (closedAd(n)) add(`NOTAM ${p.id} : ${notamTag(n).toLowerCase()}, voir ${n.ref}`, `${p.id} : NOTAM ${notamTag(n).toLowerCase()}`)
  const wx = wxNames(obsWx(m))
  if (/\b(FEW|SCT|BKN|OVC|\/{6})\d{0,3}(CB|TCU)\b/.test(obsPart(m))) wx.push("CB ou TCU")
  if (wx.length) add(`En ce moment : ${wx.join(", ")}`)
  for (const s of d.sigmets || []) if (s.km !== null && s.km < 50) add(`SIGMET ${sigName(s)} : ${sigWhere(s)}, ${sigLevels(s)}, ${sigWhen(s)}`, `SIGMET ${sigName(s)}`)
  const c = ceilingFt(m)
  if (c !== null && c < 1000) add(`Plafond bas : ${c} ft`)
  if (typeof m.temp === "number" && typeof m.dewp === "number" && m.temp - m.dewp <= 2) add(`Risque de brouillard : écart de ${Math.round(m.temp - m.dewp)}° avec le point de rosée`, "Risque de brouillard")
  if (m.wgst) add(`Rafales observées : ${m.wgst} kt`)
  for (const x of windTrends(m)) add(`${x.type} dans le METAR : vent ${windText(x)}`)
  if (t) {
    const start = Date.now() / 1000, stop = start + FRISE_H * 3600
    for (const f of t.fcsts) {
      if (f.timeTo <= start || f.timeFrom >= stop) continue
      const names = wxNames(f.wxString || "")
      if ((f.clouds || []).some(q => ["CB", "TCU"].includes(q.type)) && !names.includes("orages")) names.push("CB ou TCU")
      if (!names.length) continue
      const prob = f.probability ? `PROB${f.probability} ` : "", kind = f.fcstChange === "TEMPO" ? "TEMPO " : ""
      add(`Prévu${prob || kind ? ` (${(prob + kind).trim()})` : ""} : ${names.join(", ")} de ${hLoc(Math.max(f.timeFrom, Math.floor(start / 3600) * 3600) * 1000)} à ${dayHour(f.timeTo * 1000)}`, `${names[0]} vers ${hLoc(Math.max(f.timeFrom, start) * 1000)}`)
    }
    const p = peakWind(t)
    if (p && p.w.wgst && p.force > (m.wgst || 0)) add(`Rafales prévues : ${p.w.wgst} kt vers ${hLoc(p.from)}${p.name ? ` (${p.name})` : ""}`, `rafales ${p.w.wgst} kt vers ${hLoc(p.from)}`)
  }
  return out
}

const cap1 = s => s.charAt(0).toUpperCase() + s.slice(1)
const oldPos = d => d.old ? `dernière position connue (${dayHour(d.old)})` : ""
const notamCount = (d, id) => !d.notams || !d.notams[id] ? "non reçus" : String(d.notams[id].length || "aucun")

// ---------- Notification ----------
async function notify(d) {
  const n = new Notification()
  n.identifier = "metar-bulletin" // celle du jour remplace celle de la veille
  n.threadIdentifier = "metar-bulletin"
  n.openURL = URLScheme.forRunningScript() // toucher → bulletin complet, avec les données du moment
  const m = d.metars[0]
  if (!m || d.stale) {
    // Jamais les données de la veille en guise de bulletin du matin
    n.title = "Bulletin météo indisponible"
    n.body = `${cap1(staleLabel(d))}. Touche pour réessayer.`
  } else {
    n.title = `${m.icaoId} ${flightCat(m)} · ${shortName(m)}, ${Math.round(m._d)} km`
    const c = ceilingFt(m), age = ageMin(m)
    const lines = [`Vent ${windText(m)} · ${visText(m)} · ${c === null && noCloudData(m) ? "plafond non mesuré" : ceilText(m)}`]
    if (m._taf) { const o = outlook(m._taf).join(". "); if (o) lines.push((m._taf._other ? `TAF ${m._taf.icaoId} : ` : "") + o) }
    const slot = slotText(m, true)
    if (slot) lines.push("🛩 " + cap1(slot))
    const a = alerts(d).slice(0, 2)
    if (a.length) lines.push("⚠️ " + cap1(a.map(x => x.k).join(" · ")))
    lines.push([...d.metars.slice(1).map(x => `${x.icaoId} ${flightCat(x)}`), `NOTAM ${d.places.map(p => `${p.id} ${notamCount(d, p.id)}`).join(", ")}`].join(" · "))
    if (age > 75) lines.push(`METAR d'il y a ${fmtAge(age)}`)
    if (d.old) lines.push(`📍 ${cap1(oldPos(d))}`)
    n.body = lines.join("\n")
  }
  await n.schedule()
}
const fmtAge = min => min < 60 ? `${min} min` : `${Math.floor(min / 60)}h${two(min % 60)}`

// ---------- Page du bulletin ----------
function tafBlock(t, charts) {
  const head = `<p class="tt"><b>TAF ${esc(t.icaoId)}</b> ${esc(tafValidity(t))}${t._other ? `<br>Terrain sans TAF : celui de ${esc(nameElev(t))}, à ${Math.round(t._d)} km de toi` : ""}</p>`
  return head + friseHTML(t) + (charts ? tafCharts(t, 0) : "") + `<pre>${esc(tafLines(t))}</pre>`
}

function summaryCard(d) {
  const m = d.metars[0], t = m._taf, cat = flightCat(m), bc = badgeColors(m, cat), al = alerts(d)
  const c = ceilingFt(m), lines = [`<b>En ce moment :</b> vent ${esc(windText(m).replace("VRB", "variable").replace("Calme", "calme").replace("Non", "non"))}, visibilité ${esc(visText(m))}, ${c === null && noCloudData(m) ? "plafond non mesuré" : ceilText(m)}.`]
  if (t) {
    const o = outlook(t).map(cap1), p = peakWind(t)
    if (o.length) lines.push(`<b>Prochaines heures${t._other ? ` (TAF de ${esc(t.icaoId)})` : ""} :</b> ${esc(o.join(". "))}.`)
    if (p) {
      const xw = !t._other && p.w.wdir !== "VRB" ? xwindText({ ...m, wdir: p.w.wdir, wspd: p.w.wspd, wgst: p.w.wgst }) : null
      lines.push(`<b>Vent le plus fort prévu :</b> ${esc(windText(p.w))}${p.name ? ` (${p.name})` : ""} vers ${hLoc(p.from)}${xw ? `, ${esc(xw.replace("🛬 Piste", "piste"))}` : ""}.`)
    }
    const slot = slotText(m)
    if (slot) lines.unshift(`<b>Meilleur créneau :</b> ${esc(slot)}.${slotNotes(d).map(n => ` <span class="wn">${esc(n)}</span>`).join("")}`)
  } else lines.push("Aucun TAF à proximité : pas de tendance pour la journée.")
  const s = sunTimes(new Date(), m.lat, m.lon)
  if (s) lines.push(`<b>Jour aéronautique :</b> de ${hLoc(s.rise.getTime() - 1800000)} à ${hLoc(s.set.getTime() + 1800000)}.`)
  return `<div class="card"><div class="h"><b>${esc(m.icaoId)}</b><span class="b" style="background:${bc.bg};color:${bc.fg}">${cat}</span><span class="age">${esc(nameElev(m))}</span></div>
    ${lines.map(l => `<p class="l">${l}</p>`).join("")}
    ${al.length ? `<div class="al">${al.map(a => `<p>⚠️ ${esc(a.s)}</p>`).join("")}</div>` : `<p class="ok">Aucun point d'attention relevé dans ces bulletins.</p>`}</div>`
}

function notamCard(p, list) {
  const head = n => `<div class="h"><b>${esc(p.id)}</b><span class="age">${n}</span></div><p class="s">${esc(p.name)}, à ${Math.round(p.km)} km</p>`
  if (!list) return `<div class="card">${head("")}<p class="l wn">NOTAM non reçus : ne pas en conclure qu'il n'y en a pas.</p></div>`
  if (!list.length) return `<div class="card">${head("aucun NOTAM")}</div>`
  const item = n => { const tag = notamTag(n); return `<div class="nm${closedAd(n) ? " cl" : ""}"><p class="nh"><b>${esc(n.ref)}</b>${tag ? `<span class="tg">${tag}</span>` : ""}</p><p class="nd">${notamDates(n)}${n.sched ? `<br>Horaires : ${esc(n.sched)}` : ""}</p><p class="nt2">${esc(unwrap(n.text))}</p></div>` }
  const top = list.slice(0, 5), rest = list.slice(5)
  return `<div class="card">${head(`${list.length} NOTAM`)}${top.map(item).join("")}${rest.length ? `<details><summary>Voir les ${rest.length} autres</summary>${rest.map(item).join("")}</details>` : ""}</div>`
}

function chartCard(list, kind, name, about) {
  const z = t => esc(t.h.replace("UTC", "Z").replace(" ", ""))
  return `<div class="card"><p class="ct"><b>${name}</b></p>${list && list.length
    ? `<div class="bts">${list.map((t, i) => `<a class="bt" href="metar-carte://${kind}/${i}" aria-label="Ouvrir la ${name} de ${z(t)}">${list.length > 1 ? z(t) : `Ouvrir la carte de ${z(t)}`}</a>`).join("")}</div><p class="s">${about}</p>`
    : `<p class="l wn">Carte non reçue. <a href="https://sofia-briefing.aviation-civile.gouv.fr/sofia/pages/meteosearch${kind}.html">La chercher sur SOFIA-Briefing</a></p>`}</div>`
}

function buildHTML(d) {
  const df = new DateFormatter()
  df.locale = "fr_FR"
  df.dateFormat = "EEEE d MMMM, HH'h'mm"
  const place = x => `${esc(nameElev(x))}, à ${Math.round(x._d)} km`
  const age = m => { const a = ageMin(m); return a > 75 ? `<span style="color:var(--wind)">il y a ${fmtAge(a)}</span>` : `il y a ${a} min` }
  const tafs = d.metars.map(m => m._taf).filter(Boolean)
  const card = (m, i) => metarCard(m, place(m), age(m), m._taf ? tafBlock(m._taf, i === 0) : `<p class="tt">${i ? "Pas de TAF pour ce terrain." : "Aucun TAF à proximité."}</p>`, rwyZoom(m, i, tafs))
  const warn = [d.stale ? `⚠️ ${staleLabel(d)} : bulletin gardé en mémoire${d.ts ? `, du ${dayHour(d.ts)}` : ""}. Ne pas l'utiliser tel quel.` : "", d.metars.length && d.old ? `📍 Position actuelle indisponible : ${oldPos(d)}.` : ""].filter(Boolean)
  const legend = ["VFR", "MVFR", "IFR", "LIFR"].map(c => `<span><i style="background:${HEX[c]}"></i>${c}</span>`).join("")
  const main = !d.metars.length ? `<p class="s">Aucune donnée. Relance le script dans un moment.</p>` : `
  ${summaryCard(d)}
  <h2>Terrain le plus proche</h2>
  <div class="legend">${legend}<span>· liseré du haut = TEMPO / PROB</span></div>
  <p class="hint">Touche un graphique ou le schéma des pistes pour l'agrandir.</p>
  ${card(d.metars[0], 0)}
  <h2>Vent et température en altitude</h2>
  ${aloftCard(d)}
  <h2>SIGMET à moins de ${SIG_KM} km</h2>
  ${sigmetCard(d)}
  <h2>NOTAM des prochaines 24 h</h2>
  <div class="cards">${d.places.map(p => notamCard(p, d.notams && d.notams[p.id])).join("")}</div>
  <p class="s nb">Heures en UTC. NOTAM des terrains seulement : ni zones, ni itinéraire. <a href="https://sofia-briefing.aviation-civile.gouv.fr/">SOFIA-Briefing</a></p>
  <h2>Cartes de Météo-France</h2>
  <div class="cards">${chartCard(d.temsi, "temsi", "TEMSI", "Temps significatif, du sol au FL150.")}${chartCard(d.wintem, "wintem", "WINTEM", "Vent et température, du FL020 au FL100.")}</div>
  ${d.metars.length > 1 ? `<h2>Autres terrains proches</h2><div class="cards">${d.metars.slice(1).map((m, i) => card(m, i + 1)).join("")}</div>` : ""}`

  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root{color-scheme:light dark;--bg:#f4f6f9;--fg:#111;--sub:#5c6370;--card:#fff;--empty:#dfe3e8;--line:#d5dae1;--rwy:#4a5361;--rwy2:#b4bbc6;--wind:#c24a00;--cMVFR:#1f69a6;--cIFR:#c0392b;--cLIFR:#9426a8}
    @media(prefers-color-scheme:dark){:root{--bg:#15181d;--fg:#f2f2f2;--sub:#9aa0a8;--card:#1f232a;--empty:#2a2f37;--line:#3a414b;--rwy:#5d6776;--rwy2:#48515d;--wind:#ff9d4d;--cMVFR:#6db8f2;--cIFR:#ff8a7a;--cLIFR:#e08cf0}}
    body{margin:0;padding:16px 14px 40px;background:var(--bg);color:var(--fg);font:15px -apple-system,system-ui;-webkit-text-size-adjust:100%}
    h1{font-size:24px;margin:4px 4px 2px;letter-spacing:-.01em}
    h2{font-size:17px;margin:22px 4px 8px}
    a{color:var(--act)}
    .day{margin:0 4px 12px;color:var(--sub);font-size:13px}
    .card{background:var(--card);border-radius:14px;padding:14px;min-width:0}
    .cards{display:grid;gap:10px}
    .h{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
    .h b{font-size:24px;letter-spacing:-.01em}
    .b{font-size:11px;font-weight:700;padding:2px 7px;border-radius:5px}
    .age{margin-left:auto;font-size:13px;color:var(--sub)}
    .s{color:var(--sub);font-size:13px;line-height:1.4;margin:2px 0 0}
    .nb{margin:8px 4px 0}
    .l{margin:8px 0 0;line-height:1.45}
    .wn{color:var(--wind)}
    .al{margin-top:12px;padding-left:10px;border-left:3px solid var(--wind)}
    .al p{margin:0;line-height:1.55}
    .ok{margin:12px 0 0;color:var(--sub);font-size:13px}
    .stale{color:var(--wind);font-size:13px;line-height:1.4;margin:0 4px 10px}
    .top{display:flex;align-items:center;gap:12px;margin-top:12px}
    .g{flex:1;display:grid;grid-template-columns:1.25fr 1fr;gap:10px 12px}
    .g i{display:block;font-style:normal;font-size:12px;color:var(--sub)}
    .g b{font-size:19px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap}
    .rw{width:112px;flex:none}
    .dec{margin-top:12px;font-size:13px;line-height:1.55}
    .tr{margin-top:8px;padding-left:9px;border-left:3px solid var(--wind);font-size:13px;line-height:1.5}.tr b{color:var(--wind)}
    pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px ui-monospace,Menlo,monospace;margin:8px 0 0;line-height:1.45}
    .tt{margin:14px 0 0;padding-top:12px;border-top:1px solid var(--line);font-size:13px;color:var(--sub);line-height:1.4}.tt b{color:var(--fg);font-size:15px}
    .frise{display:flex;margin:12px 2.5% 0 11.875%;gap:2px}
    .fc{flex:1;min-width:0}.ft{height:4px;border-radius:2px;margin-bottom:2px}.fb{height:14px;border-radius:3px}
    .fl{font-size:10px;color:var(--sub);margin-top:3px;white-space:nowrap}
    .hist{width:100%;height:auto;margin-top:10px;display:block}
    .hist .ax{font-size:8px;fill:var(--sub);font-family:-apple-system,system-ui}
    .hist .gl{stroke:var(--sub);stroke-width:.5;opacity:.35}
    .nt{opacity:.13}@media(prefers-color-scheme:dark){.nt{opacity:.42}}
    .legend{display:flex;flex-wrap:wrap;gap:10px;font-size:11px;color:var(--sub);margin:0 4px 8px}
    .legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
    .nm{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
    .nm.cl .tg{background:#c0392b;color:#fff}
    .nh{margin:0;display:flex;align-items:center;gap:8px}
    .tg{font-size:12px;font-weight:650;padding:2px 7px;border-radius:5px;background:var(--empty)}
    .nd{margin:3px 0 0;font-size:12px;color:var(--sub);line-height:1.4}
    .nt2{margin:6px 0 0;font-size:13px;line-height:1.45;white-space:pre-line;overflow-wrap:anywhere}
    summary{margin-top:12px;color:var(--act);font-size:15px;padding:8px 0}
    .ct{margin:0 0 10px;font-size:18px}
    .bts{display:flex;gap:8px}.bts .bt{flex:1}
    .wa{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
    .wa th{font-size:13px;font-weight:400;color:var(--sub);text-align:left;white-space:nowrap;padding:4px 8px 4px 0}
    .wa td{padding:6px 8px 6px 0;vertical-align:top}.wa tr+tr>*{border-top:1px solid var(--line)}
    .wa b{display:block;font-size:15px;font-weight:650;white-space:nowrap}.wa i{font-style:normal;font-size:13px;color:var(--sub)}
    .wa .z{font-size:13px;line-height:1.35}
    .card>.nm:first-child{margin-top:0;padding-top:0;border-top:0}
    .bt{display:block;text-align:center;text-decoration:none;font-weight:650;padding:12px;border-radius:10px;margin-bottom:8px;background:color-mix(in srgb,var(--act) 14%,transparent)}
    @media(min-width:760px){.cards{grid-template-columns:1fr 1fr;align-items:start}.card:only-child{grid-column:1/-1}}
    .zoom{cursor:pointer;-webkit-tap-highlight-color:transparent}
    .hint{color:var(--sub);font-size:12px;margin:-2px 4px 8px}
    #zv{position:fixed;inset:0;z-index:9;display:flex;flex-direction:column;gap:10px;box-sizing:border-box;padding:6px 12px calc(14px + var(--sb,0px));background:var(--bg);-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;touch-action:pan-y}
    #zv[hidden]{display:none}
    /* Cadre de la page, qui coupe ce qui sort de l'écran pendant l'animation */
    #pw{display:flow-root;position:relative;margin:-16px -14px -40px;padding:16px 14px 40px}
    #pw.mv{overflow:hidden;min-height:calc(100vh + 160px);padding-bottom:140px}
    /* Double de l'écran agrandi pendant l'animation, avec l'arrondi de l'appareil (--cr) et l'ombre qui le suit. Il est dessiné dans la page :
       derrière les boutons de Scriptable, iOS n'affiche pas l'écran agrandi (élément fixe) mais laisse passer la page, qui se voyait donc au-dessus de lui */
    #pe{display:none;position:absolute;left:0;right:0;top:0;pointer-events:none;background:var(--bg);border-radius:var(--cr,0) 0 0 var(--cr,0);box-shadow:0 0 33px rgba(0,0,0,.3)}
    #pw.mv #pe{display:block}
    #zv.mv{border-top-left-radius:var(--ct,0);border-bottom-left-radius:var(--cr,0)}
    #zv.an{pointer-events:none}
    .zh{position:relative;display:flex;align-items:center;justify-content:center;min-height:44px}
    .zh b{font-size:17px}
    /* Bouton rond en verre, réglé sur le ✕ de Scriptable (mesuré en mode sombre et en mode clair) : même place, centre de la couleur du fond en clair,
       éclat et reflet en haut et en bas, fin bord plus foncé sur les côtés. Éclat, reflet et bord sont dessinés avec la flèche pour rester réguliers. Scriptable place le ✕ à 20 points du bord sur iPhone, 10 sur iPad. */
    #zb{position:absolute;left:8px;top:0;width:44px;height:44px;padding:0;display:grid;place-items:center;border:0;border-radius:50%;color:var(--fg);touch-action:pan-y;-webkit-tap-highlight-color:transparent;
      background:var(--gl1);-webkit-backdrop-filter:blur(18px) saturate(var(--gl7));backdrop-filter:blur(18px) saturate(var(--gl7));
      box-shadow:0 4px 8px -2px var(--gl4);transition:transform .45s cubic-bezier(.3,1.9,.45,1)}
    #zb svg{position:absolute;left:-1px;top:-1px}
    @media(min-width:700px) and (min-height:700px){#zb{left:-2px}}
    /* Sous le doigt : le bouton grossit et s'éclaire ; au relâchement, il reprend sa forme avec un léger rebond */
    #zb::after{content:"";position:absolute;inset:0;border-radius:50%;background:radial-gradient(circle at 50% 40%,var(--gl5),transparent 75%);opacity:0;transition:opacity .4s}
    #zb.on{transform:scale(1.2);transition:transform .16s cubic-bezier(.2,.8,.3,1)}
    #zb.on::after{opacity:1;transition-duration:.1s}
    #zr{flex:none;background:var(--card);border-radius:14px;padding:12px 14px;box-sizing:border-box;overflow:auto;touch-action:pan-y}
    #zt{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums}#zt span{font-weight:400;color:var(--sub);font-size:13px}
    #zr p{margin:8px 0 0;font-size:13px}
    .zg{display:grid;grid-template-columns:1.25fr 1fr;gap:8px 12px;margin-top:8px}
    .zg i{display:block;font-style:normal;font-size:12px;color:var(--sub)}
    .zg b{font-size:19px;font-weight:650;font-variant-numeric:tabular-nums}.zg .b{display:inline-block;font-size:13px;margin-top:2px}
    .tr .b{margin-left:4px}
    #zc{flex:1;min-height:0;touch-action:none;cursor:crosshair}
    #zc svg{width:100%;height:100%;margin:0}
    #zc .cur{stroke:var(--act);stroke-width:2;vector-effect:non-scaling-stroke}
    /* Pistes agrandies : vent, schéma et tableau, puis le curseur d'heure en bas */
    .rz{flex:none;width:112px}
    #zv.rv #zr{flex:1;min-height:0;display:flex;flex-direction:column;background:none;border-radius:0;padding:0}
    #zv.rv #zt{background:var(--card);border-radius:14px 14px 0 0;padding:12px 14px 0}
    #zv.rv #zd{display:contents}
    #zv.rv #zc{flex:none}#zv.rv #zc svg{height:auto;display:block;overflow:visible}
    .rc{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;align-content:flex-start;gap:2px 12px;min-height:var(--rc,0);box-sizing:border-box;padding:5px 14px 11px;border-radius:0 0 14px 14px;background:var(--card)}
    .rc>b{font-size:21px;font-weight:650;font-variant-numeric:tabular-nums}
    .rx{color:var(--wind);font-size:13px;font-weight:650;line-height:1.45;margin-left:auto}.rx small{font-size:12px;font-weight:400}
    .rs{--card:var(--bg);flex:1 1 0;min-height:230px;margin:8px 0;display:flex}.rs svg{width:100%;height:100%}
    .rt{background:var(--card);border-radius:14px;padding:6px 8px 8px;font-variant-numeric:tabular-nums}
    .rl{display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:8px;align-items:center;padding:3px 8px;border-radius:8px;font-size:14px;line-height:1.25}
    .rl>:first-child{display:flex;align-items:center}.rl b{flex:none;width:44px;font-size:18px}.rl small{font-size:11px;line-height:1.2;color:var(--sub)}.rl small b{display:inline;font-size:11px;font-weight:600;color:var(--fg)}
    .rl span{display:block;font-weight:600}.rl em{display:block;font-style:normal;font-size:12px;color:var(--wind)}
    .rl.on{background:color-mix(in srgb,var(--act) 17%,transparent);box-shadow:inset 3px 0 var(--act)}
    .rl.th{font-size:12px;color:var(--sub)}
    #zr .rt p{margin:4px 8px 0;font-size:11px;color:var(--wind)}
    #zr .rt p.ld{color:var(--sub)}
    #zc .knob{fill:var(--act);stroke:#fff;stroke-width:2}
    :root{--act:#0066d6;--gl1:transparent;--gl2:1;--gl3:.32;--gl4:rgba(0,0,0,.03);--gl7:1;--gl8:1;--gl5:rgba(0,102,214,.28);--gl6:#0d0e10}
    @media(prefers-color-scheme:dark){:root{--act:#4da3ff;--gl1:rgba(250,253,255,.137);--gl2:.2;--gl3:.85;--gl4:transparent;--gl7:1.8;--gl8:.045;--gl5:rgba(255,255,255,.55);--gl6:#fff}}
    @media(min-width:700px) and (orientation:portrait){.zg{grid-template-columns:repeat(4,1fr)}}
    @media(orientation:landscape){#zv{display:grid;grid-template:auto 1fr/1fr 2.15fr}#zv[hidden]{display:none}.zh{grid-column:1/-1}#zr{min-height:0;align-self:start;max-height:100%}}
    @media(orientation:landscape) and (max-height:600px){#zr{padding:8px 12px}#zr .zg b{font-size:16px}.zg .b{font-size:12px!important}.zg{gap:4px 10px;margin-top:4px}#zr .tr{margin-top:6px;line-height:1.35;font-size:12px}}
    @media(orientation:landscape){#zv.rv{grid-template:auto minmax(0,1fr) auto/minmax(0,1fr)}#zv.rv #zr{display:grid;grid-template:auto auto minmax(0,1fr)/1.1fr 1fr;column-gap:12px;align-self:stretch;overflow:hidden}.rs{grid-column:2;grid-row:1/4;min-height:0;margin:0}.rt{margin-top:8px;overflow:auto;touch-action:pan-y;align-self:start;max-height:calc(100% - 8px);box-sizing:border-box}}
    @media(orientation:landscape) and (max-height:600px){.rl{padding:1px 8px;line-height:1.15;font-size:13px}.rl b{font-size:16px}.rl small{line-height:1.1}.rl em{font-size:11px}.rt{padding:4px 8px 5px}}
  </style></head><body><div id="pw"><div id="pg">
  <h1>Bulletin météo</h1><p class="day">${esc(cap1(df.string(new Date(d.ts || Date.now()))))}</p>
  ${warn.map(w => `<p class="stale">${esc(cap1(w))}</p>`).join("")}
  ${main}
  <p class="s nb" style="margin-top:24px">Aide à la préparation : ne remplace pas le dossier météo et NOTAM officiel avant un vol. Sources : NOAA (METAR, TAF, SIGMET), Météo-France par Open-Meteo, CC BY 4.0 (altitude), SOFIA-Briefing, DGAC / SIA (NOTAM), Météo-France (cartes).</p>
  </div><div id="pe"></div></div>
  <script>
    // Texte des graphiques : même taille à l'écran sur iPhone et iPad
    function fitCharts() {
      document.querySelectorAll("svg.hist").forEach(function (s) {
        var k = s.getBoundingClientRect().width / 320
        if (!k) return
        s.querySelectorAll("text").forEach(function (t) { t.style.fontSize = (11 / k) + "px" })
        var f = innerWidth < 760 ? 1 : 1.1 / k
        s.querySelectorAll("polyline,line").forEach(function (l) {
          if (l.getAttribute("stroke-width") === "2") l.classList.add("tk")
          if (l.classList.contains("tk")) l.setAttribute("stroke-width", 2 * f)
        })
        s.querySelectorAll("circle").forEach(function (c) { c.setAttribute("r", 2.6 * f); c.setAttribute("stroke-width", 1.5 * f) })
      })
    }
    fitCharts()
    addEventListener("resize", fitCharts)
  </script>
  <div id="zv" hidden>
    <div class="zh"><button id="zb" aria-label="Retour"><svg viewBox="0 0 46 46" width="46" height="46" aria-hidden="true"><defs>
      <linearGradient id="zg1" x2="0" y2="1"><stop offset=".02" stop-color="#fff"/><stop offset=".05" stop-color="#fff" stop-opacity=".74"/><stop offset=".1" stop-color="#fff" stop-opacity=".38"/><stop offset=".16" stop-color="#fff" stop-opacity=".2"/><stop offset=".25" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/><stop offset=".8" stop-color="#fff" stop-opacity=".35"/><stop offset=".9" stop-color="#fff" stop-opacity=".5"/><stop offset=".95" stop-color="#fff" stop-opacity=".78"/><stop offset=".98" stop-color="#fff"/></linearGradient>
      <linearGradient id="zg2" x2="0" y2="1"><stop stop-color="#fff"/><stop offset=".15" stop-color="#fff" stop-opacity=".45"/><stop offset=".4" stop-color="#fff" stop-opacity="0"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/><stop offset=".85" stop-color="#fff" stop-opacity=".45"/><stop offset="1" stop-color="#fff"/></linearGradient>
      <linearGradient id="zg3"><stop/><stop offset=".15" stop-opacity=".53"/><stop offset=".5" stop-opacity=".25"/><stop offset=".85" stop-opacity=".53"/><stop offset="1"/></linearGradient></defs>
      <circle cx="23" cy="23" r="22" fill="url(#zg1)" style="opacity:var(--gl8)"/><circle cx="23" cy="23" r="21.5" fill="none" stroke="url(#zg2)" stroke-width=".9" style="opacity:var(--gl2)"/><circle cx="23" cy="23" r="22.3" fill="none" stroke="url(#zg3)" stroke-width=".56" style="opacity:var(--gl3)"/>
      <path d="M26.5 15l-8 8 8 8" fill="none" stroke="var(--gl6)" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg></button><b id="zn"></b></div>
    <div id="zr"><div id="zt"></div><div id="zd"></div></div>
    <div id="zc"></div>
  </div>
  <script>
    // Graphique agrandi : ouverture au toucher, lecture au doigt, retour à la page là où on l'a laissée
    (function () {
      var $ = function (id) { return document.getElementById(id) }
      var box = null, data = null, svg = null, plot = null, cur = null, knob = null, html = "", sel = 0, scroll = 0
      var two = function (n) { return String(n).padStart(2, "0") }
      function scale() {
        var r = svg.getBoundingClientRect(), v = svg.viewBox.baseVal, k = Math.min(r.width / v.width, r.height / v.height)
        return { k: k, left: r.left + (r.width - v.width * k) / 2 }
      }
      // Affiche la valeur la plus proche de l'heure t, parmi celles que couvre le graphique
      function show(t) {
        var best = -1
        data.s.forEach(function (o, i) {
          if (o.t < plot[0] - 1 || o.t > plot[1] + 1) return
          if (best < 0 || Math.abs(o.t - t) < Math.abs(data.s[best].t - t)) best = i
        })
        if (best < 0) return
        var o = data.s[best], d = new Date(o.t * 1000), now = Date.now() / 1000
        sel = o.t
        var x = plot[2] + (o.t - plot[0]) / (plot[1] - plot[0]) * (plot[3] - plot[2])
        cur.setAttribute("x1", x); cur.setAttribute("x2", x)
        if (knob) knob.setAttribute("cx", x)
        var min = Math.round(Math.abs(o.t - now) / 60), ago = min < 60 ? min + " min" : Math.floor(min / 60) + " h " + two(min % 60)
        var name = o.n ? o.n : data.kind === "taf" ? "Prévision à " : o.t > data.now ? "Tendance à " : "Relevé de "
        $("zt").innerHTML = name + two(d.getUTCHours()) + two(d.getUTCMinutes()) + "Z <span>(" + two(d.getHours()) + ":" + two(d.getMinutes()) + " loc.) · " + (o.t > now ? "dans " : "il y a ") + ago + "</span>"
        while (best > 0 && data.s[best].h === undefined) best--
        if (html === data.s[best].h) return
        var rows = $("zd").querySelector(".rt"), top = rows ? rows.scrollTop : 0
        $("zd").innerHTML = html = data.s[best].h
        rows = $("zd").querySelector(".rt") // absent quand un graphique s'ouvre après des pistes
        if (rows) rows.scrollTop = top // tableau défilé (écran couché) : il reste en place
      }
      function rwy() { return data.kind === "rwy" }
      // Hauteur fixe, celle du texte le plus long : le graphique ne bouge pas sous le doigt
      function fixHeight(portrait) {
        var z = $("zr"), max = 0
        z.style.height = rwy() ? "" : "auto"
        html = ""
        if (rwy()) { // seule la carte du vent change de hauteur : on réserve la plus grande
          z.style.removeProperty("--rc")
          data.s.forEach(function (o) { if (o.h) { $("zd").innerHTML = o.h; max = Math.max(max, $("zd").firstElementChild.offsetHeight) } })
          z.style.setProperty("--rc", max + "px")
          return
        }
        if (!portrait) return
        data.s.forEach(function (o) { if (o.h) { $("zd").innerHTML = o.h; max = Math.max(max, z.offsetHeight) } })
        z.style.height = Math.min(max, innerHeight * 0.42) + "px"
      }
      // Taille figée à l'ouverture : quand la page est masquée, iOS retire du bas de l'écran la bande de la barre d'accueil,
      // et tout rétrécissait d'un coup à la fin du mouvement. Cette bande est donc laissée vide dès le départ.
      var wide = 0
      function lock() {
        var z = $("zv"), small = Math.min(screen.width, screen.height) < 700
        var band = !small ? 20 : innerWidth > innerHeight ? 21 : 34, off = $("pg").hidden
        wide = innerWidth
        z.style.height = ""
        z.style.setProperty("--sb", (off ? 0 : band) + "px")
        var h = z.offsetHeight
        z.style.height = h + "px"
        corners(h + (off ? band : 0))
      }
      // Arrondi de l'écran selon l'appareil, en points (relevé dans le simulateur d'Apple). Une page web ne peut pas le demander à iOS :
      // l'appareil est reconnu à la taille de son écran (et, en 820 x 1180, à ses couleurs : iPad Air 18, iPad 25). Appareil inconnu, à bouton d'accueil ou en fenêtre : coins droits.
      var CORNERS = { "375x812": 44, "390x844": 47.33, "393x852": 55, "402x874": 62, "414x896": devicePixelRatio > 2 ? 39 : 41.5, "420x912": 62, "428x926": 53.33, "430x932": 55, "440x956": 62,
        "744x1133": 21.5, "820x1180": matchMedia("(color-gamut:p3)").matches ? 18 : 25, "834x1194": 18, "834x1210": 30, "1024x1366": 18, "1032x1376": 30 }
      // r : arrondi ; top : hauteur de l'écran au-dessus de l'écran agrandi, derrière les boutons de Scriptable ; h : hauteur de l'écran
      var edge = { r: 0, top: 200, h: 3000 }
      function corners(used) {
        var a = Math.min(screen.width, screen.height), b = Math.max(screen.width, screen.height), land = innerWidth > innerHeight
        var h = land ? a : b, top = h - used, r = CORNERS[a + "x" + b] || 0
        var full = innerWidth === (land ? b : a) && top >= 0 && top < 200
        edge = full && r ? { r: r, top: top, h: h } : { r: 0, top: 200, h: 3000 }
        r = edge.r
        var d = Math.max(0, r - edge.top) // part de l'arrondi du haut qui tombe sur l'écran agrandi lui-même
        ;["zv", "pe"].forEach(function (id) { $(id).style.setProperty("--cr", r + "px") })
        $("zv").style.setProperty("--ct", d ? (r - Math.sqrt(r * r - d * d)) + "px " + d + "px" : "0px")
      }
      // Cale le bord arrondi sur le haut et le bas de l'écran, à l'endroit où la page est défilée
      function placeEdge() {
        var s = $("pe").style
        s.top = scrollY - edge.top + "px"; s.height = edge.h + "px"
      }
      function draw() {
        var o = matchMedia("(orientation:landscape)").matches ? "l" : "p"
        $("zt").textContent = "–"
        fixHeight(o === "p")
        $("zc").innerHTML = box.querySelector('template[data-o="' + o + '"]').innerHTML
        svg = $("zc").firstElementChild
        svg.setAttribute("preserveAspectRatio", "xMidYMin")
        plot = svg.dataset.plot.split(",").map(Number)
        cur = document.createElementNS("http://www.w3.org/2000/svg", "line")
        cur.setAttribute("class", "cur"); cur.setAttribute("y1", plot[4]); cur.setAttribute("y2", plot[5])
        svg.appendChild(cur)
        knob = null
        if (rwy()) {
          knob = document.createElementNS("http://www.w3.org/2000/svg", "circle")
          knob.setAttribute("class", "knob"); knob.setAttribute("r", 7); knob.setAttribute("cy", plot[5])
          svg.appendChild(knob)
        }
        var k = scale().k, f = innerWidth < 760 ? 1 : 1.1 / k
        svg.querySelectorAll("text").forEach(function (t) { t.style.fontSize = Math.min(13 / k, 9.2) + "px" })
        svg.querySelectorAll('polyline,line').forEach(function (l) { if (l.getAttribute("stroke-width") === "2") l.setAttribute("stroke-width", 2 * f) })
        show(sel)
      }
      function open(b) {
        settle()
        box = b; data = JSON.parse($("z-" + b.dataset.k).textContent)
        // Au départ : le dernier relevé, ou l'heure actuelle pour un TAF
        var past = data.s.filter(function (o) { return o.t <= data.now })
        sel = data.kind === "taf" || !past.length ? Date.now() / 1000 : past[past.length - 1].t
        $("zn").textContent = data.title
        $("zv").classList.toggle("rv", rwy())
        scroll = Math.max(0, scrollY)
        headroom(true)
        $("zv").hidden = false
        document.body.style.overflow = "hidden"
        lock()
        placeEdge()
        draw()
        slide(1, 0, opened)
      }
      // La page est masquée une fois l'écran agrandi en place, sinon elle resterait visible en haut, derrière la barre d'état et les boutons de Scriptable
      function opened() { $("pg").hidden = true; headroom(false); scrollTo(0, 0) }
      // Rien ne se dessine au-dessus du début de la page : pour que l'ombre monte jusqu'en haut de l'écran même sans défilement,
      // la page est allongée en haut le temps du mouvement, et défilée d'autant. Rien ne bouge à l'écran.
      function headroom(on) {
        var room = on ? Math.max(0, 140 - scroll) : 0
        $("pw").style.paddingTop = room ? 16 + room + "px" : ""
        scrollTo(0, scroll + room)
      }
      function closed() {
        headroom(false)
        $("zv").hidden = true; $("zc").innerHTML = ""
        document.body.style.overflow = ""
      }
      function reveal() {
        $("pg").hidden = false
        fitCharts() // l'écran a pu tourner entre-temps
        headroom(true)
        placeEdge()
      }
      function close() {
        settle()
        if (!box) return
        box = null
        reveal()
        slide(0, 1, closed)
      }
      // Glissement à la manière d'iOS : l'écran agrandi arrive par la droite et y repart, la page bouge un peu dessous.
      // q : part de l'écran agrandi sortie à droite (0 en place, 1 parti)
      var anims = [], end = null
      // L'écran agrandi et son double dans la page (pe) avancent ensemble ; la page recule de 28 % dessous.
      var PARTS = ["zv", "pg", "pe"]
      function pose(q) {
        var w = $("pw").offsetWidth, x = function (v) { return "translateX(" + v + "px)" }
        return [{ transform: x(q * w) }, { transform: x((q - 1) * 0.28 * w), opacity: 0.55 + 0.45 * q }, { transform: x(q * w) }]
      }
      function moving(on) { ["zv", "pw"].forEach(function (id) { $(id).classList.toggle("mv", on) }) }
      function slide(from, to, done) {
        end = done
        if (matchMedia("(prefers-reduced-motion:reduce)").matches || !$("zv").animate) return settle()
        var a = pose(from), b = pose(to), o = { duration: 160 + 220 * Math.abs(to - from), easing: "cubic-bezier(.32,.72,0,1)", fill: "both" }
        moving(true)
        $("zv").classList.add("an")
        anims = PARTS.map(function (id, i) { return $(id).animate([a[i], b[i]], o) })
        anims[0].onfinish = settle
      }
      // Termine le mouvement en cours, tout de suite si un autre toucher arrive avant la fin
      function settle() {
        if (!end) return
        var done = end
        end = null; swipe = null
        done()
        anims.forEach(function (a) { a.onfinish = null; a.cancel() })
        anims = []
        PARTS.forEach(function (id) { $(id).style.transform = $(id).style.opacity = "" })
        moving(false)
        $("zv").classList.remove("an")
      }

      // Retour en balayant depuis le bord gauche : l'écran suit le doigt, puis part ou revient selon l'élan.
      // Cette bande est à gauche des graphiques, la lecture au doigt n'est donc pas gênée.
      var EDGE = 32, swipe = null, swiped = 0
      $("zv").addEventListener("pointerdown", function (e) {
        if (!box || end || !e.isPrimary || e.clientX > EDGE) return
        swipe = { id: e.pointerId, x: e.clientX, y: e.clientY, on: false, q: 0, v: 0, lx: e.clientX, lt: e.timeStamp }
      })
      $("zv").addEventListener("pointermove", function (e) {
        var s = swipe
        if (!s || e.pointerId !== s.id) return
        var dx = e.clientX - s.x, dy = Math.abs(e.clientY - s.y)
        if (!s.on) {
          if (dy > 10 && dy > dx) { swipe = null; return }
          if (dx < 8 || dx < dy) return
          s.on = true
          s.x += 8 // pas de saut au départ
          dx -= 8
          press(false)
          try { this.setPointerCapture(e.pointerId) } catch (x) {}
          reveal()
          end = opened
          moving(true)
        }
        if (e.timeStamp > s.lt) s.v = 0.6 * (e.clientX - s.lx) / (e.timeStamp - s.lt) + 0.4 * s.v
        s.lx = e.clientX; s.lt = e.timeStamp
        s.q = Math.max(0, Math.min(1, dx / innerWidth))
        var p = pose(s.q)
        PARTS.forEach(function (id, i) { $(id).style.transform = p[i].transform; $(id).style.opacity = p[i].opacity || "" })
      })
      ;["pointerup", "pointercancel"].forEach(function (n) {
        $("zv").addEventListener(n, function (e) {
          var s = swipe
          if (!s || e.pointerId !== s.id) return
          swipe = null
          if (!s.on) return
          swiped = Date.now()
          var v = e.timeStamp - s.lt > 80 ? 0 : s.v // doigt arrêté avant d'être levé : pas d'élan
          var leave = n === "pointerup" && (v > 0.35 || (s.q > 0.5 && v > -0.35))
          if (leave) box = null
          slide(s.q, leave ? 1 : 0, leave ? closed : opened)
        })
      })

      // Bouton retour : il réagit sous le doigt, assez longtemps pour que ça se voie même sur un toucher bref
      var down = 0
      function press(on) { $("zb").classList.toggle("on", on); if (on) down = Date.now() }
      $("zb").addEventListener("pointerdown", function () { press(true) })
      ;["pointerup", "pointercancel"].forEach(function (n) { $("zb").addEventListener(n, function () { setTimeout(press, Math.max(0, 130 - (Date.now() - down)), false) }) })
      $("zb").addEventListener("click", function () {
        if (Date.now() - swiped < 400) return
        setTimeout(close, Math.max(0, 130 - (Date.now() - down)))
      })
      document.querySelectorAll(".zoom").forEach(function (b) {
        b.addEventListener("click", function () { open(b) })
        b.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(b) } })
      })
      addEventListener("keydown", function (e) { if (box && e.key === "Escape") close() })
      addEventListener("resize", function () {
        if (box && innerWidth === wide) return // seule la hauteur utile change : voir lock
        settle()
        if (box) { lock(); draw() }
      })
      var on = false
      function move(e) {
        var s = scale(), v = svg.viewBox.baseVal
        show(plot[0] + (v.x + (e.clientX - s.left) / s.k - plot[2]) / (plot[3] - plot[2]) * (plot[1] - plot[0]))
      }
      // Aucun défilement ni zoom de la page pendant la lecture (sinon le toucher suivant peut être ignoré)
      $("zc").addEventListener("touchstart", function (e) { e.preventDefault() }, { passive: false })
      $("zc").addEventListener("pointerdown", function (e) {
        if (e.clientX <= EDGE) return // bord gauche : retour en balayant
        on = true
        try { this.setPointerCapture(e.pointerId) } catch (x) {}
        move(e)
      })
      $("zc").addEventListener("pointermove", function (e) { if (on) move(e) })
      ;["pointerup", "pointercancel"].forEach(function (n) { $("zc").addEventListener(n, function () { on = false }) })
    })()
  </script>
  </body></html>`
}

// Les liens s'ouvrent dans Safari. Celui d'une carte est redemandé au moment du toucher, car il change à chaque demande.
function attachLinks(wv, d) {
  wv.shouldAllowRequest = req => {
    const url = String(req.url), k = /^metar-carte:\/\/(temsi|wintem)\/(\d+)/.exec(url)
    if (k) {
      const old = d[k[1]][Number(k[2])]
      getCharts(k[1]).then(l => l.find(t => t.date === old.date) || old, () => old).then(t => Safari.open(t.link))
      return false
    }
    if (/^https:/.test(url)) { Safari.open(url); return false }
    return true
  }
}

// ---------- Main ----------
const data = await getData()
if (config.runsInApp) {
  const wv = new WebView()
  await wv.loadHTML(buildHTML(data))
  attachLinks(wv, data)
  await wv.present(true)
} else {
  await notify(data)
}
Script.complete()
