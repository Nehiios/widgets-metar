// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: orange; icon-glyph: sun;
//
// Bulletin météo aéronautique du matin : les 3 terrains les plus proches, le premier en détail,
// avec les NOTAM et le lien vers la carte TEMSI.
//
// Lancé par une automatisation de l'app Raccourcis (« Exécuter le script », 7h10) : envoie une notification.
// Lancé depuis Scriptable, ou en touchant la notification : affiche le bulletin complet, avec les données du moment.
//
// Sources, sans clé ni compte : aviationweather.gov (NOAA) pour les METAR et TAF,
// SOFIA-Briefing (DGAC / SIA) pour les NOTAM et le lien de la TEMSI (carte de Météo-France).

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

// Limites du tracé, gardées sur les graphiques (même code que les autres scripts)
const plotData = (t0, t1, l, r, y0, y1) => `data-plot="${[t0, t1, l, r, y0, y1].map(v => Math.round(v * 10) / 10).join(",")}"`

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
// La carte n'est pas recopiée dans le bulletin : les conditions d'AEROWEB l'interdisent.
async function getTemsi() {
  const d = await sofia([[":operation", "postTemsi"], ["zone", "FRANCE"]])
  return (d.zones || []).flatMap(z => z.temsi || []).filter(t => String(t.link).startsWith("/"))
    .map(t => ({ h: t.deadline || "", date: t.date || "", link: METEO_FRANCE + t.link }))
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

    const [tafs, notams, temsi] = await Promise.all([
      loadJSON(`https://aviationweather.gov/api/data/taf?ids=${ids.join(",")}&format=json`).catch(() => null),
      getNotams(places.map(p => p.id)).catch(() => null),
      getTemsi().catch(() => null),
      ...metars.map(async m => { m._rwys = await getRunways(m.icaoId) })
    ])
    for (const m of metars) {
      const own = (tafs || []).filter(t => t.icaoId === m.icaoId && t.rawTAF).sort((a, b) => Date.parse(b.issueTime) - Date.parse(a.issueTime))[0]
      m._taf = own ? cleanTaf(own) : null
    }
    // Terrain sans TAF : celui du terrain le plus proche qui en a un
    const near = nearTafs[0]
    if (!metars[0]._taf && near) metars[0]._taf = cleanTaf({ ...near, _other: near.icaoId !== ids[0] })
    const data = { metars, places, notams, temsi, old, ts: Date.now() }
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
  return head + friseHTML(t) + (charts ? tafCeilSVG(t) + tafWindSVG(t) : "") + `<pre>${esc(tafLines(t))}</pre>`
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

function buildHTML(d) {
  const df = new DateFormatter()
  df.locale = "fr_FR"
  df.dateFormat = "EEEE d MMMM, HH'h'mm"
  const place = x => `${esc(nameElev(x))}, à ${Math.round(x._d)} km`
  const age = m => { const a = ageMin(m); return a > 75 ? `<span style="color:var(--wind)">il y a ${fmtAge(a)}</span>` : `il y a ${a} min` }
  const card = (m, i) => metarCard(m, place(m), age(m), m._taf ? tafBlock(m._taf, i === 0) : `<p class="tt">${i ? "Pas de TAF pour ce terrain." : "Aucun TAF à proximité."}</p>`)
  const warn = [d.stale ? `⚠️ ${staleLabel(d)} : bulletin gardé en mémoire${d.ts ? `, du ${dayHour(d.ts)}` : ""}. Ne pas l'utiliser tel quel.` : "", d.metars.length && d.old ? `📍 Position actuelle indisponible : ${oldPos(d)}.` : ""].filter(Boolean)
  const legend = ["VFR", "MVFR", "IFR", "LIFR"].map(c => `<span><i style="background:${HEX[c]}"></i>${c}</span>`).join("")
  const main = !d.metars.length ? `<p class="s">Aucune donnée. Relance le script dans un moment.</p>` : `
  ${summaryCard(d)}
  <h2>Terrain le plus proche</h2>
  <div class="legend">${legend}<span>· liseré du haut = TEMPO / PROB</span></div>
  ${card(d.metars[0], 0)}
  <h2>NOTAM des prochaines 24 h</h2>
  <div class="cards">${d.places.map(p => notamCard(p, d.notams && d.notams[p.id])).join("")}</div>
  <p class="s nb">Heures en UTC. NOTAM des terrains seulement : ni zones, ni itinéraire. <a href="https://sofia-briefing.aviation-civile.gouv.fr/">SOFIA-Briefing</a></p>
  <h2>TEMSI France</h2>
  <div class="card">${d.temsi && d.temsi.length
    ? d.temsi.map((t, i) => `<a class="bt" href="metar-temsi://${i}">Ouvrir la carte de ${esc(t.h.replace("UTC", "Z").replace(" ", ""))}</a>`).join("") + `<p class="s">Carte de Météo-France, du sol au FL150.</p>`
    : `<p class="l wn">Carte non reçue. <a href="https://sofia-briefing.aviation-civile.gouv.fr/sofia/pages/meteosearchtemsi.html">La chercher sur SOFIA-Briefing</a></p>`}</div>
  ${d.metars.length > 1 ? `<h2>Autres terrains proches</h2><div class="cards">${d.metars.slice(1).map((m, i) => card(m, i + 1)).join("")}</div>` : ""}`

  return `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root{color-scheme:light dark;--bg:#f4f6f9;--fg:#111;--sub:#5c6370;--card:#fff;--empty:#dfe3e8;--line:#d5dae1;--rwy:#4a5361;--rwy2:#b4bbc6;--wind:#c24a00;--cMVFR:#1f69a6;--cIFR:#c0392b;--cLIFR:#9426a8;--act:#0066d6}
    @media(prefers-color-scheme:dark){:root{--bg:#15181d;--fg:#f2f2f2;--sub:#9aa0a8;--card:#1f232a;--empty:#2a2f37;--line:#3a414b;--rwy:#5d6776;--rwy2:#48515d;--wind:#ff9d4d;--cMVFR:#6db8f2;--cIFR:#ff8a7a;--cLIFR:#e08cf0;--act:#4da3ff}}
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
    .bt{display:block;text-align:center;text-decoration:none;font-weight:650;padding:12px;border-radius:10px;margin-bottom:8px;background:color-mix(in srgb,var(--act) 14%,transparent)}
    @media(min-width:760px){.cards{grid-template-columns:1fr 1fr;align-items:start}.card:only-child{grid-column:1/-1}}
  </style></head><body>
  <h1>Bulletin météo</h1><p class="day">${esc(cap1(df.string(new Date(d.ts || Date.now()))))}</p>
  ${warn.map(w => `<p class="stale">${esc(cap1(w))}</p>`).join("")}
  ${main}
  <p class="s nb" style="margin-top:24px">Aide à la préparation : ne remplace pas le dossier météo et NOTAM officiel avant un vol. Sources : NOAA (METAR, TAF), SOFIA-Briefing, DGAC / SIA (NOTAM), Météo-France (TEMSI).</p>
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
      })
    }
    fitCharts()
    addEventListener("resize", fitCharts)
  </script></body></html>`
}

// Les liens s'ouvrent dans Safari. Celui de la TEMSI est redemandé au moment du toucher, car il change à chaque demande.
function attachLinks(wv, d) {
  wv.shouldAllowRequest = req => {
    const url = String(req.url), k = /^metar-temsi:\/\/(\d+)/.exec(url)
    if (k) {
      const old = d.temsi[Number(k[1])]
      getTemsi().then(l => l.find(t => t.date === old.date) || l[0] || old, () => old).then(t => Safari.open(t.link))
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
