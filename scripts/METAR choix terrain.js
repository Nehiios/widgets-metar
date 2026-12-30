// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: brown; icon-glyph: sf:wand.and.stars;
// Variables used by Scriptable.
// icon-color: deep-blue; icon-glyph: plane;
//
// Petit widget « choix de terrain »
// Widget : code OACI de la station METAR la plus proche + catégorie de vol + distance.
// Toucher le widget : fenêtre de choix
//   1. saisir un code OACI (METAR + TAF de ce terrain)
//   2. le terrain le plus proche (1 METAR + 1 TAF)
//   3. les terrains les plus proches (3 METAR + 3 TAF)
// Source : aviationweather.gov (NOAA), aucune clé API nécessaire.
// NOTAM du terrain saisi : SOFIA-Briefing (DGAC / SIA), sans compte.
// Terrain sans METAR : estimation par modèle météo, open-meteo.com (CC BY 4.0, gratuit pour un usage personnel).

const REFRESH_MIN = 5   // iOS décide en dernier ressort (souvent 5 à 15 min)
const LIST_N = 3        // nombre de stations dans la vue détaillée
const FRISE_H = 12      // nombre d'heures de la frise TAF
const CEIL_H = 12       // nombre d'heures du graphique de plafond du TAF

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

// Données du petit widget : station METAR la plus proche uniquement
async function getWidgetData() {
  const cache = P("metar_choix_widget.json")
  try {
    const loc = await getLocation()
    const metars = await nearest("metar", loc, 1)
    await Promise.all(metars.map(async m => { m._rwys = await getRunways(m.icaoId) }))
    const data = { metars, tafs: [] }
    try { fm.writeString(cache, JSON.stringify(data)) } catch (e) {}
    return { ...data, stale: false }
  } catch (e) {
    const f = failReason(e)
    if (fm.fileExists(cache)) return { ...JSON.parse(fm.readString(cache)), stale: true, ...f }
    return { metars: [], tafs: [], stale: true, ...f }
  }
}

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

// Bulletin d'un terrain précis (null s'il n'en publie pas)
async function exactIcao(kind, icao, userLoc) {
  const rawKey = kind === "metar" ? "rawOb" : "rawTAF"
  const extra = kind === "metar" ? "&hours=24" : "" // terrain à horaires limités : le dernier METAR peut dater de plusieurs heures
  let data = []
  try { data = await loadJSON(`https://aviationweather.gov/api/data/${kind}?ids=${icao}&format=json${extra}`) } catch (e) {
    if (!/^HTTP 40[04]$/.test(e.message)) throw e // 400 / 404 : code inconnu de la NOAA ; le reste est une vraie panne
  }
  const valid = data.filter(x => x[rawKey] && typeof x.lat === "number")
  if (!valid.length) return null
  const time = x => kind === "metar" ? (x.obsTime || 0) : Date.parse(x.issueTime || 0) || 0
  valid.sort((a, b) => time(b) - time(a))
  const x = valid[0]
  x._d = userLoc ? distKm(userLoc.latitude, userLoc.longitude, x.lat, x.lon) : null
  return x
}

// ---------- Estimation pour un terrain sans METAR ----------
// Prévision des modèles de Météo-France (AROME, puis ARPEGE) au point du terrain. Ils ne publient pas de visibilité :
// elle est déduite de l'humidité au sol. Comparée à 1 000 METAR français (28/12/2026) : vent et température proches,
// plafond approximatif, visibilité peu fiable. D'où l'absence de catégorie VFR / IFR.
const EST_LEVELS = [1000, 950, 925, 900, 850, 800, 750, 700]
async function getEstimate(icao, pos) {
  const vars = ["temperature_2m", "relative_humidity_2m", "dew_point_2m", "pressure_msl", "wind_speed_10m", "wind_direction_10m", "wind_gusts_10m",
    "cloud_cover_low", "cloud_cover_mid", ...EST_LEVELS.flatMap(l => [`relative_humidity_${l}hPa`, `geopotential_height_${l}hPa`])]
  const req = new Request(`https://api.open-meteo.com/v1/forecast?latitude=${pos.latitude.toFixed(4)}&longitude=${pos.longitude.toFixed(4)}&hourly=${vars.join(",")}&models=meteofrance_seamless&wind_speed_unit=kn&timeformat=unixtime&past_hours=1&forecast_hours=${CEIL_H + 2}`)
  req.timeoutInterval = 12
  const data = await req.loadJSON() // en cas de refus (trop de demandes) : { error, reason }
  const h = data && data.hourly
  if (!h || !Array.isArray(h.time)) throw new Error("Open-Meteo : réponse sans données")
  const val = (name, i) => h[name] && typeof h[name][i] === "number" ? h[name][i] : null
  const now = Date.now() / 1000, i0 = h.time.reduce((a, t, i) => t <= now ? i : a, -1)
  if (i0 < 0 || i0 + 1 >= h.time.length) throw new Error("Open-Meteo : heure actuelle absente")
  const f = (now - h.time[i0]) / 3600
  const mix = name => { // valeur à l'heure actuelle, entre les deux heures qui l'encadrent
    const a = val(name, i0), b = val(name, i0 + 1)
    return a === null || b === null ? (a === null ? b : a) : a + (b - a) * f
  }
  // Vent écrit comme dans un METAR : direction à 10° près, rafales seulement si elles dépassent le vent de 10 kt.
  // La rafale d'une heure est le maximum de l'heure qui la précède.
  const wind = (spd, dir, gust) => {
    if (spd === null || dir === null) return { wdir: null, wspd: null, wgst: null }
    const wspd = Math.round(spd), g = gust === null ? 0 : Math.round(gust)
    return { wspd, wdir: wspd ? Math.round(dir / 10) * 10 % 360 || 360 : 0, wgst: g - wspd >= 10 ? g : null }
  }
  const uv = i => { const s = val("wind_speed_10m", i), d = val("wind_direction_10m", i); return s === null || d === null ? null : [s * Math.sin(d * Math.PI / 180), s * Math.cos(d * Math.PI / 180)] }
  const a = uv(i0), b = uv(i0 + 1)
  let cur = wind(null, null, null)
  if (a && b) {
    const u = a[0] + (b[0] - a[0]) * f, v = a[1] + (b[1] - a[1]) * f
    cur = wind(Math.hypot(u, v), (Math.atan2(u, v) * 180 / Math.PI + 360) % 360, val("wind_gusts_10m", i0 + 1))
  }
  if (cur.wspd === null) throw new Error("Open-Meteo : vent absent")
  const list = [{ t: now, w: cur }]
  for (let i = i0 + 1; i < h.time.length && h.time[i] <= now + CEIL_H * 3600; i++) {
    const w = wind(val("wind_speed_10m", i), val("wind_direction_10m", i), val("wind_gusts_10m", i))
    if (w.wspd !== null) list.push({ t: h.time[i], w })
  }
  const terrain = (await getTerrains())[icao]
  return {
    icaoId: icao, name: terrain ? terrain.nom : "", lat: pos.latitude, lon: pos.longitude, obsTime: now, rawOb: "", ...cur,
    temp: mix("temperature_2m"), dewp: mix("dew_point_2m"), altim: mix("pressure_msl"),
    low: mix("cloud_cover_low"), mid: mix("cloud_cover_mid"), rh: mix("relative_humidity_2m"),
    ceil: estCeiling(mix, data.elevation), _est: list, _rwys: await getRunways(icao),
  }
}
// Plafond estimé en pieds au-dessus du sol : premier niveau presque saturé quand les nuages bas couvrent au moins la moitié
// du ciel ; à défaut, base calculée avec l'écart température / point de rosée. null : pas de plafond bas ; undefined : inconnu.
function estCeiling(get, elev) {
  const low = get("cloud_cover_low")
  if (low === null) return undefined
  if (low < 50) return null
  for (const l of EST_LEVELS) {
    const z = get(`geopotential_height_${l}hPa`), rh = get(`relative_humidity_${l}hPa`)
    if (z !== null && rh !== null && typeof elev === "number" && z > elev && rh >= 95) return (z - elev) * 3.28084
  }
  const t = get("temperature_2m"), d = get("dew_point_2m")
  return t === null || d === null ? undefined : Math.max(0, t - d) * 400
}
const estCeilText = c => c === undefined ? "–" : c === null ? "Aucun bas" : `≈ ${c < 1000 ? Math.max(100, Math.round(c / 100) * 100) : Math.round(c / 500) * 500} ft`
// Seuils d'humidité réglés sur ces mêmes METAR : ils repèrent environ la moitié des visibilités réduites, avec de fausses alertes
const estVisText = rh => rh === null ? "–" : rh >= 98 ? "< 5 km ?" : rh >= 96 ? "< 8 km ?" : "> 8 km"
// Piste en service probable : la plus favorable au vent estimé. Sens incertain si un vent tourné de 20° en désigne un autre,
// ou si le vent est trop faible pour décider. Rend { rwy, alt, weak }, ou null sans piste connue.
function estRunway(m, w) {
  const x = crosswind({ _rwys: m._rwys, ...w })
  if (!x) return null
  if (!x.rwy) return { rwy: null, alt: [], weak: true }
  const alt = [-20, 20].map(d => crosswind({ _rwys: m._rwys, ...w, wdir: (w.wdir + d + 360) % 360 }).rwy)
    .filter((n, i, l) => parseInt(n) !== parseInt(x.rwy) && l.indexOf(n) === i)
  return { rwy: x.rwy, alt, weak: w.wspd < 5 }
}
function estRunwayText(r) {
  if (!r.rwy) return "Piste en service : vent calme, au choix"
  return `Piste en service estimée : ${r.rwy}${r.weak ? " (vent faible, autre sens possible)" : r.alt.length ? ` (ou ${r.alt.join(" / ")} si le vent tourne un peu)` : ""}`
}

// ---------- NOTAM du terrain choisi (SOFIA-Briefing) ----------
const SOFIA = "https://sofia-briefing.aviation-civile.gouv.fr/sofia"
const two = n => String(n).padStart(2, "0")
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
  if (!status || status[1] !== "200" || !msg) throw new Error("SOFIA : " + (msg ? decodeHTML(msg[1]).trim() : "réponse illisible"))
  return JSON.parse(decodeHTML(msg[1]))
}

// Les NOTAM demandent un cookie de session, donné par n'importe quelle page de SOFIA.
// HEAD d'abord : la page entière pèse plus de 1 Mo.
async function sofiaCookie() {
  for (const method of ["HEAD", "GET"]) {
    const req = new Request(SOFIA + "/pages/prepavol.html")
    req.method = method
    req.timeoutInterval = 6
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
// NOTAM d'un terrain : { id, list }. list vaut null s'ils n'ont pas été reçus, à ne jamais présenter comme « aucun NOTAM ».
async function notamsOf(icao) {
  try { return { id: icao, list: (await getNotams([icao]))[icao] || null } } catch (e) {
    return { id: icao, list: null, unknown: /Aucun aérodrome trouvé/.test(String(e && e.message)) }
  }
}
function notamCard({ id, list, unknown }) {
  const head = n => `<div class="h"><b>${esc(id)}</b><span class="age">${n}</span></div>`
  if (!list) return `<div class="card">${head("")}<p class="l wn">${unknown ? "Terrain inconnu de SOFIA-Briefing : NOTAM non disponibles ici." : "NOTAM non reçus : ne pas en conclure qu'il n'y en a pas."}</p></div>`
  if (!list.length) return `<div class="card">${head("aucun NOTAM")}</div>`
  const item = n => { const tag = notamTag(n); return `<div class="nm${closedAd(n) ? " cl" : ""}"><p class="nh"><b>${esc(n.ref)}</b>${tag ? `<span class="tg">${tag}</span>` : ""}</p><p class="nd">${notamDates(n)}${n.sched ? `<br>Horaires : ${esc(n.sched)}` : ""}</p><p class="nt2">${esc(unwrap(n.text))}</p></div>` }
  const top = list.slice(0, 5), rest = list.slice(5)
  return `<div class="card">${head(`${list.length} NOTAM`)}${top.map(item).join("")}${rest.length ? `<details><summary>${rest.length > 1 ? `Voir les ${rest.length} autres` : "Voir le dernier"}</summary>${rest.map(item).join("")}</details>` : ""}</div>`
}

// Données de la vue détaillée selon le choix { mode: "icao" | "one" | "many", icao }
async function getViewData(choice) {
  const notes = []
  const asking = choice.mode === "icao" ? notamsOf(choice.icao) : null // en même temps que la météo, pour ne pas allonger l'attente
  let loc = null
  try { loc = await getLocation() } catch (e) {}
  let metars, tafs, h1, h2, estimating = null
  if (choice.mode === "icao") {
    const icao = choice.icao
    // Panne réseau : à ne pas confondre avec un terrain sans bulletin
    let failM = null, failT = null
    const [em, et] = await Promise.all([
      exactIcao("metar", icao, loc).catch(e => { failM = e; return null }),
      exactIcao("taf", icao, loc).catch(e => { failT = e; return null }),
    ])
    if (failM && failT) throw failM
    if (failM || failT) notes.push(`${failM ? "METAR" : "TAF"} de ${icao} non récupéré (réseau / NOAA). Réessaie dans un instant.`)
    const noM = !em && !failM, noT = !et && !failT
    metars = em ? [em] : []
    tafs = et ? [et] : []
    h1 = `METAR ${icao}`; h2 = `TAF ${icao}`
    // METAR trop ancien (plus de 3 h) : on l'affiche avec son âge et on ajoute la station la plus proche
    if (em && ageMin(em) > 180) {
      const ref = { latitude: em.lat, longitude: em.lon, icao }
      const near = tagRelative(await nearest("metar", ref, 1), ref)
      notes.push(`Dernier METAR de ${icao} publié il y a ${fmtAge(ageMin(em))} : terrain peut-être fermé.`)
      if (near.length) { metars = [em, ...near]; h1 = `METAR ${icao} + station la plus proche` }
    }
    if (noM || noT) {
      // position du terrain : celle de son bulletin s'il en a un, sinon coordonnées connues
      const src = em || et
      const pos = src ? { latitude: src.lat, longitude: src.lon } : await getAirportPos(icao)
      if (!pos) {
        notes.push(`${icao} : ${noM && noT ? "aucun bulletin" : noM ? "aucun METAR" : "aucun TAF"} et coordonnées inconnues. Ajoute le terrain dans COORDS_MANUAL en haut du script.`)
      } else {
        const ref = { ...pos, icao }
        const n = noM && noT ? LIST_N : 1
        if (noM) {
          estimating = getEstimate(icao, pos).catch(e => { notes.push(`Estimation pour ${icao} indisponible (Open-Meteo). Réessaie plus tard.`); return null })
        }
        if (noM) { metars = tagRelative(await nearest("metar", pos, n), ref); h1 = n > 1 ? `METAR autour de ${icao}` : "METAR le plus proche" }
        if (noT) { tafs = tagRelative(await nearest("taf", pos, n), ref); h2 = n > 1 ? `TAF autour de ${icao}` : "TAF le plus proche" }
        notes.push(noM && noT ? `${icao} n'a aucun METAR (24 h) ni TAF : stations les plus proches.`
          : noM ? `${icao} n'a aucun METAR sur les dernières 24 h : station la plus proche.`
          : `${icao} n'a pas de TAF en cours : station la plus proche.`)
      }
    }
  } else {
    if (!loc) throw new Error("Position indisponible")
    const n = choice.mode === "one" ? 1 : LIST_N
    ;[metars, tafs] = await Promise.all([nearest("metar", loc, n), nearest("taf", loc, n)])
    h1 = n === 1 ? "METAR le plus proche" : "METAR les plus proches"
    h2 = n === 1 ? "TAF le plus proche" : "TAF les plus proches"
  }
  await Promise.all(metars.map(async m => { m._rwys = await getRunways(m.icaoId) }))
  const [est, notams] = await Promise.all([estimating, asking, attachHistory(metars)])
  for (const n of (notams && notams.list) || []) if (closedAd(n)) notes.unshift(`⚠️ NOTAM ${notams.id} : ${notamTag(n).toLowerCase()}, voir ${n.ref} plus bas.`)
  return { metars, tafs, est, notams, stale: false, notes, h1, h2 }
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
function distTxt(x) { return typeof x._d === "number" ? `${Math.round(x._d)} km` : "" }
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

// Frise TAF dans le widget : une case par heure, liseré du haut = TEMPO/PROB plus défavorable,
// teinte assombrie = nuit, heures UTC sous la frise toutes les 4 h (au début de la case)
function friseWidget(w, t, width) {
  const tl = tafTimeline(t)
  const row = w.addStack()
  row.topAlignContent()
  txt(row, `TAF ${t.icaoId}`, 9, SUB, "semibold")
  row.addSpacer(6)
  const frise = row.addStack()
  frise.layoutVertically()
  const cells = frise.addStack()
  cells.spacing = 2
  const cw = Math.floor((width - 2 * (FRISE_H - 1)) / FRISE_H)
  const t0 = tl[0].time.getTime() / 1000
  const nights = nightRanges(t.lat, t.lon, t0, t0 + FRISE_H * 3600)
  for (const h of tl) {
    const hex = inRanges(nights, h.time.getTime() / 1000 + 1800) ? HEX_NIGHT : HEX
    const col = cells.addStack()
    col.layoutVertically()
    col.spacing = 1
    const top = col.addStack()
    top.size = new Size(cw, 3)
    top.cornerRadius = 1
    top.backgroundColor = h.tempo ? new Color(hex[h.tempo]) : new Color("#000000", 0)
    const cell = col.addStack()
    cell.size = new Size(cw, 8)
    cell.cornerRadius = 2
    cell.backgroundColor = h.base === "?" ? EMPTY : new Color(hex[h.base])
  }
  // Repères : un bloc de largeur fixe par intervalle, pour rester calé sur les cases
  const hours = frise.addStack()
  const block = (i, n) => { const b = hours.addStack(); b.size = new Size(n * (cw + 2) - (i + n === FRISE_H ? 2 : 0), 9); return b }
  const first = tl.findIndex(h => h.time.getUTCHours() % 4 === 0)
  if (first > 0) block(0, first).addSpacer()
  for (let i = first; i < FRISE_H - 1; i += 4) { // pas de repère sous la dernière case, trop étroite
    const b = block(i, i + 4 < FRISE_H - 1 ? 4 : FRISE_H - i)
    txt(b, String(tl[i].time.getUTCHours()).padStart(2, "0") + "Z", 7, SUB).lineLimit = 1
    b.addSpacer()
  }
  row.addSpacer(4)
  txt(row, `+${FRISE_H}h`, 9, SUB)
}

// Couleur de texte par catégorie, lisible en clair comme en sombre
const CAT_TXT = {
  MVFR: Color.dynamic(new Color("#1f69a6"), new Color("#6db8f2")),
  IFR: Color.dynamic(new Color("#c0392b"), new Color("#ff8a7a")),
  LIFR: Color.dynamic(new Color("#9426a8"), new Color("#e08cf0")),
}

// Mini-dessin des pistes, nord en haut : pistes, et flèche d'où vient le vent (cercle en pointillés si VRB).
// Une image ne suit pas le mode sombre : couleurs choisies pour les deux fonds.
const RWY_IMG = 40
function rwyImage(m) {
  const ends = m._rwys || []
  if (!ends.length) return null
  const x = crosswind(m) || {}, r = Math.PI / 180, C = RWY_IMG / 2, RING = C - 1.5
  const placed = ends.filter(e => typeof e.x === "number")
  let pts
  if (placed.length >= 4 && (!x.rwy || placed.some(e => e.name === x.rwy))) pts = placed
  else { // positions inconnues : piste retenue seule, ou toutes croisées au centre s'il n'y en a pas
    const i = ends.findIndex(e => e.name === x.rwy)
    pts = (i < 0 ? ends : ends.slice(i - i % 2, i - i % 2 + 2)).map(e => ({ ...e, x: -Math.sin(e.hdg * r), y: -Math.cos(e.hdg * r) }))
  }
  const xs = pts.map(e => e.x), ys = pts.map(e => e.y)
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2
  const k = 11.5 / Math.max(...pts.map(e => Math.hypot(e.x - cx, e.y - cy)))
  const at = e => new Point(C + (e.x - cx) * k, C - (e.y - cy) * k)

  const g = new DrawContext()
  g.size = new Size(RWY_IMG, RWY_IMG)
  g.opaque = false
  g.respectScreenScale = true
  const line = (list, width, color) => {
    const p = new Path()
    p.move(list[0])
    list.slice(1).forEach(q => p.addLine(q))
    g.addPath(p)
    g.setStrokeColor(color)
    g.setLineWidth(width)
    g.strokePath()
  }
  const polar = (d, rad) => new Point(C + rad * Math.sin(d * r), C - rad * Math.cos(d * r))
  const ORANGE = new Color("#e67e22")
  if (x.vrb) for (let d = 0; d < 360; d += 30) line([polar(d, RING), polar(d + 8, RING), polar(d + 16, RING)], 2, ORANGE)
  else {
    g.setStrokeColor(new Color("#8e8e93", 0.5))
    g.setLineWidth(1)
    g.strokeEllipse(new Rect(C - RING, C - RING, 2 * RING, 2 * RING))
  }
  const pairs = []
  for (let i = 0; i + 1 < pts.length; i += 2) pairs.push([pts[i], pts[i + 1]])
  const on = p => !x.rwy || p.some(e => e.name === x.rwy)
  pairs.sort((p, q) => on(p) - on(q)) // la piste retenue passe au-dessus
  for (const p of pairs) line(p.map(at), on(p) && x.rwy ? 4 : 2.5, new Color("#7d8796", on(p) ? 1 : 0.45))
  if (x.rwy) {
    const d = m.wdir, tip = polar(d, 12.5), rad = Math.hypot(12.5 + 4, 4), da = Math.atan2(4, 12.5 + 4) / r
    line([polar(d, C - 0.5), tip], 2.5, ORANGE)
    line([polar(d - da, rad), tip, polar(d + da, rad)], 2.5, ORANGE)
  }
  return g.getImage()
}
function buildWidget(d) {
  const w = new ListWidget()
  w.backgroundColor = BG
  w.setPadding(12, 14, 10, 14)
  w.refreshAfterDate = new Date(Date.now() + REFRESH_MIN * 60 * 1000)
  w.url = URLScheme.forRunningScript() // toucher → fenêtre de choix

  const m = d.metars[0]
  if (!m) {
    txt(w, "METAR / TAF", 15, FG, "bold")
    w.addSpacer(4)
    txt(w, d.reason === "position" ? "Position indisponible" : d.reason === "réseau" ? "Réseau / NOAA indisponible" : "Données indisponibles", 11, SUB)
    if (d.err) txt(w, d.err, 8, SUB)
    w.addSpacer()
    txt(w, "Toucher : choisir un terrain", 9, SUB)
    return w
  }

  const cat = flightCat(m)
  const age = ageMin(m)
  const ageColor = d.stale || age > 75 ? new Color("#e67e22") : SUB

  // Lignes réparties sur toute la hauteur ; écarts fixes sur les iPad au petit widget moins haut (155 points)
  const { width, height } = Device.screenSize()
  const compact = Device.isPad() && Math.min(width, height) < 1000
  const gap = () => compact ? w.addSpacer(5) : w.addSpacer()

  const top = w.addStack()
  top.centerAlignContent()
  txt(top, m.icaoId, 30, FG, "bold")
  const plan = rwyImage(m)
  if (plan) {
    top.addSpacer()
    top.addImage(plan).imageSize = new Size(RWY_IMG, RWY_IMG)
  }
  gap()

  // Catégorie + distance · altitude
  const row = w.addStack()
  row.centerAlignContent()
  badge(row, cat, badgeColors(m, cat))
  row.addSpacer(6)
  const sub = d.stale ? "⚠️ " + staleLabel(d) : [distTxt(m), elevFt(m)].filter(Boolean).join(" · ")
  txt(row, sub, 10, d.stale ? new Color("#e67e22") : SUB).lineLimit = 1

  gap()

  // Vent + QNH
  const qnh = m.altim ? `Q${Math.round(m.altim)}` : ""
  const wt = txt(w, `🌬 ${windText(m)}${qnh ? "  " + qnh : ""}`, 11, FG, "semibold")
  wt.lineLimit = 1
  wt.minimumScaleFactor = 0.7

  // Vent sur la meilleure piste (rien par vent calme ou VRB : la ligne du vent le dit déjà)
  const x = crosswind(m)
  if (x && x.rwy) {
    gap()
    const xt = txt(w, xwindText(m, true).replace("🛬 ", ""), 10, SUB)
    xt.lineLimit = 1
    xt.minimumScaleFactor = 0.7
  }

  // Visibilité et plafond ; la valeur qui dégrade la catégorie en prend la couleur
  gap()
  const c = ceilingFt(m)
  const col = k => cat !== "VFR" && k === cat && CAT_TXT[cat] ? CAT_TXT[cat] : FG
  const vc = w.addStack()
  const part = (s, color) => { const p = txt(vc, s, 11, color, "semibold"); p.lineLimit = 1; p.minimumScaleFactor = 0.7 }
  part(`👁 ${visText(m)}`, col(catFrom(null, visSM(m))))
  vc.addSpacer(8)
  part(`☁️ ${c !== null ? c + " ft" : noCloudData(m) ? "non mesuré" : "aucun"}`, col(catFrom(c, null)))

  w.addSpacer()
  // « il y a … » en direct (mis à jour par iOS, avec les secondes : « 10 min, 33 secs »), en 9 pour tenir sur la ligne
  const ageRow = w.addStack()
  ageRow.centerAlignContent()
  txt(ageRow, "il y a ", 9, ageColor)
  const live = ageRow.addDate(m.obsTime ? new Date(m.obsTime * 1000) : new Date(m.reportTime))
  live.applyRelativeStyle()
  live.font = Font.systemFont(9)
  live.textColor = ageColor
  live.lineLimit = 1
  live.minimumScaleFactor = 0.7
  // À droite : alerte brouillard, sinon fin / début du jour aéronautique
  const corner = cornerInfo(m)
  if (corner) {
    ageRow.addSpacer(8)
    txt(ageRow, corner.text, 9, corner.color, "semibold").lineLimit = 1
  }
  return w
}

// ---------- Fenêtre de choix ----------
const lastPath = P("metar_choix_last.txt")
function readLast() { try { return fm.fileExists(lastPath) ? fm.readString(lastPath).trim() : "" } catch (e) { return "" } }

async function askChoice() {
  const last = readLast()
  const a = new Alert()
  a.title = "METAR / TAF"
  a.message = "Que veux-tu afficher ?"
  a.addAction("Saisir un code OACI" + (last ? ` (dernier : ${last})` : ""))
  a.addAction("Le terrain le plus proche")
  a.addAction("Les terrains les plus proches")
  a.addAction("🗑 Vider le cache")
  a.addCancelAction("Annuler")
  const i = await a.presentSheet()
  if (i === 1) return { mode: "one" }
  if (i === 2) return { mode: "many" }
  if (i === 3) {
    const c = new Alert()
    c.title = "Vider le cache ?"
    c.message = "Position mémorisée, derniers bulletins du widget et pistes seront supprimés. Le dernier code OACI est conservé."
    c.addDestructiveAction("Vider")
    c.addCancelAction("Annuler")
    if (await c.presentAlert() === 0) {
      clearCache()
      const ok = new Alert()
      ok.title = "Cache vidé"
      ok.addAction("OK")
      await ok.presentAlert()
    }
    return askChoice()
  }
  if (i !== 0) return null

  let msg = "3 ou 4 caractères, par exemple LFPO"
  while (true) {
    const b = new Alert()
    b.title = "Code OACI"
    b.message = msg
    b.addTextField("LFPO", last)
    b.addAction("Afficher")
    b.addCancelAction("Annuler")
    const r = await b.presentAlert()
    if (r === -1) return null
    const code = b.textFieldValue(0).trim().toUpperCase()
    if (/^[A-Z0-9]{3,4}$/.test(code)) {
      try { fm.writeString(lastPath, code) } catch (e) {}
      return { mode: "icao", icao: code }
    }
    msg = "Code invalide : 3 ou 4 lettres/chiffres, par exemple LFPO"
  }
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

// Vent observé sur HIST_H heures : un point par relevé, un trait orange jusqu'à la rafale.
// Si le METAR annonce un TEMPO ou BECMG de vent, le graphique se prolonge jusqu'à la fin de cette tendance.
function windHistSVG(hist, m, z) {
  const now = Date.now() / 1000, t0 = now - HIST_H * 3600
  const trends = windTrends(m).map(x => ({ a: x.from, b: x.to, s: x.wspd, g: Math.max(x.wspd, x.wgst || 0), type: x.type, txt: `${x.type} ${windText(x)}` }))
  const t1 = Math.max(now, ...trends.map(x => x.b))
  const all = (hist || []).filter(h => windNum(h.wspd)), obs = all.filter(h => h.t >= t0)
  if (obs.length < 2) return ""
  const prev = all.filter(h => h.t < t0).pop()              // fait démarrer la courbe au bord gauche
  const edge = prev && obs[0].t - prev.t <= 5400 ? [{ t: t0, wspd: prev.wspd + (obs[0].wspd - prev.wspd) * (t0 - prev.t) / (obs[0].t - prev.t) }] : []
  const draw = (X, Y) => {
    const pts = edge.concat(obs)
    let s = ""
    for (let i = 1; i < pts.length; i++) if (pts[i].t - pts[i - 1].t <= 5400) // trou dans les relevés : pas de trait
      s += `<line x1="${X(pts[i - 1].t).toFixed(1)}" y1="${Y(pts[i - 1].wspd).toFixed(1)}" x2="${X(pts[i].t).toFixed(1)}" y2="${Y(pts[i].wspd).toFixed(1)}" stroke="var(--fg)" stroke-width="2" stroke-linecap="round"/>`
    s += obs.filter(h => h.wgst).map(h => `<path d="M${X(h.t).toFixed(1)} ${Y(h.wspd).toFixed(1)}V${Y(h.wgst).toFixed(1)}M${(X(h.t) - 3).toFixed(1)} ${Y(h.wgst).toFixed(1)}h6" fill="none" stroke="var(--wind)" stroke-width="2"/>`).join("")
    return (trends.length ? windNow(X, Y) : "") + windHatch(X, Y, trends, `ht-${m.icaoId}${z ? z.id : ""}`) + s + obs.map(h => `<circle cx="${X(h.t).toFixed(1)}" cy="${Y(h.wspd).toFixed(1)}" r="2.6" fill="var(--fg)" stroke="var(--fg)" stroke-width="1.5"/>`).join("")
  }
  const right = (z ? z.W : 320) - 8, X0 = t => 38 + (t - t0) / (t1 - t0) * (right - 38) // même échelle que windFrame, pour les étiquettes
  return windFrame({ z, t0, t1, x: m, top: Math.max(...obs.map(h => Math.max(h.wspd, h.wgst || 0)), ...trends.map(x => x.g)), draw,
    band: tagBand(trends.map(x => ({ x: X0(x.a), end: X0(x.b), col: "var(--wind)", fill: "var(--wind)", txt: x.txt })), right),
    title: "Vent (kt)" + (obs.some(h => h.wgst) || trends.some(x => x.g > x.s) ? " · orange = rafales" : "") + (trends.length ? ` · hachures = ${[...new Set(trends.map(x => x.type))].join(" / ")}` : ""), label: `Vent observé sur ${HIST_H} h`,
    arrows: obs.map(h => ({ t: h.t, dir: h.wdir, s: h.wspd })) })
}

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

// Graphique visibilité (échelle log) + plafond (plafonné à 5000 ft) sur HIST_H heures
function histSVG(hist, m, z) {
  // seuls les relevés des HIST_H dernières heures sont tracés (sinon points empilés au bord gauche)
  if (hist) {
    const tStart = Date.now() / 1000 - HIST_H * 3600
    const i0 = hist.findIndex(h => h.t >= tStart)
    const rest = i0 < 0 ? [] : hist.slice(i0)
    if (i0 > 0 && rest.length && rest[0].t > tStart + 60) {
      // le relevé juste avant la fenêtre sert à faire démarrer la courbe au bord gauche (sans point)
      const a = hist[i0 - 1], b = rest[0], f = (tStart - a.t) / (b.t - a.t)
      const mix = (x, y) => x === null || y === null ? x : x + (y - x) * f
      rest.unshift({ t: tStart, edge: true, vis: mix(a.vis, b.vis), ceil: mix(a.ceil, b.ceil), noCeil: f < 0.5 ? a.noCeil : b.noCeil, unk: a.unk || b.unk })
    }
    hist = rest
  }
  if (!hist || hist.length < 2) return `<p class="s" style="margin-top:8px">Historique insuffisant pour tracer le graphique.</p>`
  // Beau temps constant : une phrase plutôt qu'un graphique vide aux fonds rouges
  if (hist.length >= 3 && hist.every(h => h.noCeil && h.vis !== null && h.vis >= 10)) {
    const real = hist.filter(h => !h.edge) // relevés réels, sans le point ajouté au bord gauche
    const unk = real.some(h => h.unk)
    const n = real.length
    return `<p class="calm">Visibilité ≥ 10 km${unk ? "" : " et pas de plafond"} sur les ${n} derniers relevés (6 h)${unk ? (real.every(h => h.unk) ? ". Plafond non mesuré par la station" : ". Plafond mesuré par moments seulement, aucun relevé") : ""}</p>`
  }
  const W = z ? z.W : 320, L = 38, R = 8, PH = z ? (z.H - 82) / 2 : 62, GAP = 46, T = 20
  const now = Date.now() / 1000, t0 = now - HIST_H * 3600
  const X = t => L + (Math.max(t0, t) - t0) / (now - t0) * (W - L - R)
  const lg = v => Math.log10(Math.max(0.1, Math.min(10, v)))
  const yVis = v => T + (1 - (lg(v) + 1) / 2) * PH                 // 0,1 km → 10 km
  const y2 = T + PH + GAP
  // Échelle du plafond adaptée à chaque station : plus haut plafond observé (+15 %),
  // arrondi à 1000/1500/2000/3000/5000 ft, minimum 1000 ft. Les « pas de plafond » sont ignorés.
  const obs = hist.filter(h => !h.noCeil).map(h => h.ceil)
  const target = (obs.length ? Math.max(...obs) : 0) * 1.15
  const CMAX = [1000, 1500, 2000, 3000, 5000].find(v => v >= target) || 5000
  const yCeil = c => y2 + (1 - Math.min(CMAX, c) / CMAX) * PH
  const yNoCeil = y2 - 15 // bande « sans plafond » au-dessus du graphique

  // Bandes de fond par catégorie (seuils FAA convertis en km pour la visibilité)
  const band = (y1, ya, yb, cat) =>
    `<rect x="${L}" y="${Math.min(ya, yb)}" width="${W - L - R}" height="${Math.abs(yb - ya)}" fill="${HEX[cat]}" opacity=".2"/>`
  const visBands = band(0, yVis(0.1), yVis(1.6), "LIFR") + band(0, yVis(1.6), yVis(4.8), "IFR")
    + band(0, yVis(4.8), yVis(8), "MVFR") + band(0, yVis(8), yVis(10), "VFR")
  const ceilBands = [[0, 500, "LIFR"], [500, 1000, "IFR"], [1000, 3000, "MVFR"], [3000, 5000, "VFR"]]
    .filter(([a]) => a < CMAX).map(([a, b, c]) => band(0, yCeil(a), yCeil(Math.min(b, CMAX)), c)).join("")

  const line = (pts, color) => {
    const p = pts.filter(q => q.y !== null)
    if (!p.length) return ""
    return `<polyline points="${p.map(q => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(" ")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>`
      + p.filter(q => !q.edge).map(q => `<circle cx="${q.x.toFixed(1)}" cy="${q.y.toFixed(1)}" r="2.6" fill="${q.open ? "var(--card)" : color}" stroke="${color}" stroke-width="1.5"/>`).join("")
  }
  const visPts = hist.map(h => ({ x: X(h.t), y: h.vis === null ? null : yVis(h.vis), edge: h.edge }))
  const ceilPts = hist.filter(h => !h.unk).map(h => ({ x: X(h.t), y: h.noCeil ? yNoCeil : yCeil(h.ceil), open: h.noCeil, edge: h.edge }))
  // Segments pleins entre plafonds mesurés, pointillés vers/depuis « sans plafond »
  let ceilLine = ""
  for (let i = 1; i < ceilPts.length; i++) {
    const a = ceilPts[i - 1], b = ceilPts[i]
    ceilLine += `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="var(--fg)" stroke-width="2" stroke-linecap="round"${a.open || b.open ? ' stroke-dasharray="3 3" opacity=".6"' : ""}/>`
  }
  ceilLine += ceilPts.filter(q => !q.edge).map(q => `<circle cx="${q.x.toFixed(1)}" cy="${q.y.toFixed(1)}" r="2.6" fill="${q.open ? "var(--card)" : "var(--fg)"}" stroke="var(--fg)" stroke-width="1.5"/>`).join("")

  const lbl = (x, y, s, anchor = "end") => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="ax">${s}</text>`
  const visTicks = [[0.2, "200 m"], ...(z ? [[0.5, "500 m"]] : []), [1, "1 km"], ...(z ? [[2, "2 km"]] : []), [5, "5 km"], [10, "10 km+"]]
    .map(([v, s]) => lbl(L - 4, yVis(v) + 3, s) + `<line x1="${L}" x2="${W - R}" y1="${yVis(v)}" y2="${yVis(v)}" class="gl"/>`).join("")
  const TICKS = { 1000: [0, 250, 500, 750, 1000], 1500: [0, 500, 1000, 1500], 2000: [0, 500, 1000, 1500, 2000],
    3000: z ? [0, 500, 1000, 1500, 2000, 2500, 3000] : [0, 1000, 2000, 3000], 5000: z ? [0, 1000, 2000, 3000, 4000, 5000] : [0, 1000, 3000, 5000] }
  const ceilTicks = TICKS[CMAX].map(c => [c, String(c)])
    .map(([c, s]) => lbl(L - 4, yCeil(c) + 3, s) + `<line x1="${L}" x2="${W - R}" y1="${yCeil(c)}" y2="${yCeil(c)}" class="gl"/>`).join("")

  // Repères horaires (UTC) toutes les 2 h, 1 h en grand
  let timeTicks = ""
  const step = z ? 3600 : 7200
  for (let t = Math.ceil(t0 / step) * step; t <= now; t += step) {
    const x = X(t), hh = String(new Date(t * 1000).getUTCHours()).padStart(2, "0")
    timeTicks += `<line x1="${x}" x2="${x}" y1="${T}" y2="${y2 + PH}" class="gl"/>` + lbl(x, y2 + PH + 12, hh + "Z", "middle")
  }

  // Nuit (hors jour aéronautique) : teinte légère sur les deux panneaux
  const nightR = nightRanges(m && m.lat, m && m.lon, t0, now)
  const nightRects = nightR.map(([a, b]) => {
    const x = X(a).toFixed(1), w = (X(b) - X(a)).toFixed(1)
    return `<rect x="${x}" y="${T}" width="${w}" height="${PH}" fill="#000" class="nt"/>`
      + `<rect x="${x}" y="${yNoCeil - 6}" width="${w}" height="${y2 + PH - yNoCeil + 6}" fill="#000" class="nt"/>`
  }).join("")
  const H = y2 + PH + 16
  return `<svg class="hist" viewBox="0 0 ${W} ${H}" ${plotData(t0, now, L, W - R, T, y2 + PH)} role="img" aria-label="Visibilité et plafond sur ${HIST_H} h">
    ${visBands}${ceilBands}${timeTicks}${visTicks}${ceilTicks}${nightRects}
    ${lbl(L, T - 8, "Visibilité (échelle log)", "start")}${nightR.length ? lbl(W - R, T - 8, "▒ nuit", "end") : ""}${lbl(L, y2 - 28, hist.some(h => h.unk && !h.edge) ? "Plafond (ft) · relevés sans mesure non tracés" : "Plafond (ft)", "start")}${lbl(L - 4, yNoCeil + 3, "sans")}
    ${line(visPts, "var(--fg)")}${ceilLine}
  </svg>`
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

function metarCharts(m, i) {
  const key = "m" + i, now = Date.now() / 1000, hist = m._hist || []
  const charts = zoomBox(key, z => histSVG(hist, m, z)) + zoomBox(key, z => windHistSVG(hist, m, z))
  const xw = w => { const s = w.wspd && w.wdir !== "VRB" ? xwindText({ ...m, wdir: w.wdir, wspd: w.wspd, wgst: w.wgst }) : null; return s ? esc(s.replace("🛬 ", "")) : "" }
  // Un METAR vaut pour l'heure de son relevé : aucune valeur n'est calculée entre deux relevés
  const list = hist.filter(h => h.t >= now - HIST_H * 3600)
    .map(h => ({ t: h.t, h: zoomCells(windText(h), h.visTxt || "–", h.ceilTxt || "–", zoomCat(m, h.cat || "?", h.t)) + `<p>${xw(h)}</p>` }))
  // Après l'heure actuelle : la tendance de vent annoncée par le dernier METAR
  const trends = windTrends(m)
  for (let t = Math.floor(now / 600) * 600 + 600; trends.some(x => t <= x.to); t += 600) {
    const on = trends.filter(x => t >= x.from && t <= x.to)
    list.push({ t, h: on.map(x => `<div class="tr"><b>${x.type} ${esc(windText(x))}</b><br>${xw(x)}</div>`).join("") || "<p>Aucune tendance annoncée à cette heure.</p>" })
  }
  return charts + (charts.includes('class="zoom"') ? zoomData(key, "METAR " + m.icaoId, "obs", list) : "")
}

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
    <polyline points="${path(list[0].est ? list : next)}" fill="none" stroke="var(--fg)" stroke-width="1.5" stroke-dasharray="3 3"/>${gusts}${ticks}</svg>`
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
  const list = m._est ? m._est.map((o, k) => ({ ...o, est: true, n: k ? "Estimation à " : "Estimation actuelle, ", extras: [] })) : hist.map(h => ({ t: h.t, w: h, sec: h.sec, extras: h.t === m.obsTime ? trendAt(h.t, "") : [] }))
  // Après maintenant : le TAF du terrain, avec la tendance du dernier METAR tant qu'elle court
  const taf = m._est ? null : tafs.find(t => t.icaoId === m.icaoId), fc = taf ? tafPeriods(taf) : [], first = Math.floor(now / 600) * 600 + 600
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
    return { t: o.t, n: o.n, h: `<div class="rc"><b>${esc(windText(o.w))}</b><div class="rx">${lines}</div>${m._est ? `<small class="er">${esc(estRunwayText(estRunway(m, o.w)))}</small>` : ""}</div><div class="rs">${rwyBigSVG(m, o.w, strongest, isWind(o.w) && windNum(o.w.wdir) ? o.sec : null)}</div>${rwyTable(m, rows, o.w, o.top, room)}` }
  })
  const slider = ZOOMS.map(z => `<template data-o="${z.id}">${rwyTimeSVG(list, now, m.icaoId, z)}</template>`).join("")
  return `<div class="zoom rz" data-k="${key}" role="button" tabindex="0" aria-label="Agrandir le schéma des pistes">${small}${slider}</div>` + zoomData(key, "Pistes " + m.icaoId + (m._est ? " (estimation)" : ""), "rwy", items)
}

// Carte d'un terrain sans METAR : estimation du modèle, sans catégorie de vol
function estCard(m) {
  const cell = (l, t) => `<div><i>${l}</i><b>${esc(t)}</b></div>`, num = v => v === null ? "–" : `${Math.round(v)}°`, pct = v => v === null ? "–" : Math.round(v / 10) * 10 + " %"
  const rwy = estRunway(m, m), xw = rwy && rwy.rwy ? xwindText(m).replace(/^🛬 Piste \S+ · /, "") : "", fog = fogTag(m).replace(/^ · /, "")
  return `<div class="card est">
    <div class="h"><b>${esc(m.icaoId)}</b><span class="b" style="background:var(--rwy)">ESTIMATION</span><span class="age">${esc(aeroText(m))}</span></div>
    <p class="s">${m.name ? esc(shortName(m)) + "<br>" : ""}Modèle météo à ${esc(obsTimeLocal(m))}. Ce n'est pas un METAR.</p>
    <div class="top"><div class="g">
      ${cell("Vent", windText(m))}${cell("Visibilité", estVisText(m.rh))}
      ${cell("Plafond", estCeilText(m.ceil))}${cell("QNH", m.altim === null ? "–" : String(Math.floor(m.altim)))}
    </div>${rwyZoom(m, "e", [])}</div>
    <div class="dec">${rwy ? `<b>${esc(estRunwayText(rwy))}</b><br>` : ""}${xw ? esc(xw) + "<br>" : ""}${num(m.temp)} / point de rosée ${num(m.dewp)}${fog ? " &nbsp;" + fog : ""}<br>Nuages bas ${pct(m.low)} · moyens ${pct(m.mid)}</div>
    <p class="s" style="margin-top:10px">Plafond approximatif, visibilité déduite de l'humidité et peu fiable : compare avec les METAR voisins. La piste est déduite du vent seul, sans les consignes du terrain.<br>Source : Open-Meteo (CC BY 4.0), modèles de Météo-France.</p></div>`
}

function buildHTML(d) {
  const place = x => esc(nameElev(x)) + (x._rel ? "<br>À " + esc(x._rel) : distTxt(x) ? ", à " + distTxt(x) : "")
  const metarCards = d.metars.map((m, i) => metarCard(m, place(m), ageHTML(m), metarCharts(m, i), rwyZoom(m, i, d.tafs))).join("") || `<p class="s">Aucun METAR disponible.</p>`

  const tafCards = d.tafs.map((t, i) => `<div class="card">
      <div class="h"><b>${esc(t.icaoId)}</b><span class="b" style="background:var(--rwy)">TAF</span><span class="age">${esc(aeroText(t))}</span></div>
      <p class="s">${place(t)}<br>${esc(tafValidity(t))}</p>
      ${friseHTML(t)}
      ${tafCharts(t, i)}
      <pre>${esc(tafLines(t))}</pre></div>`).join("") || `<p class="s">Aucun TAF disponible.</p>`

  const est = d.est ? estCard(d.est) : ""
  const hint = /class="zoom[ "]/.test(est + metarCards + tafCards) ? `<p class="hint">Touche un graphique ou le schéma des pistes pour l'agrandir.</p>` : ""

  const legend = ["VFR", "MVFR", "IFR", "LIFR"].map(c => `<span><i style="background:${HEX[c]}"></i>${c}</span>`).join("")

  // NOTAM : après les bulletins du terrain, ou avant ceux des voisins s'il n'en a aucun
  const notams = d.notams ? `<h2>NOTAM des prochaines 24 h</h2><div class="cards">${notamCard(d.notams)}</div>
  <p class="s nb">Heures en UTC. NOTAM du terrain seulement : ni zones, ni itinéraire. Source : <a href="https://sofia-briefing.aviation-civile.gouv.fr/">SOFIA-Briefing</a>, DGAC / SIA. À vérifier dans le dossier officiel avant un vol.</p>` : ""
  const own = d.notams && [...d.metars, ...d.tafs].some(x => x.icaoId === d.notams.id)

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
    .frise{display:flex;gap:3px;margin-top:10px}
    .fc{flex:1;min-width:0}
    .ft{height:4px;border-radius:2px;margin-bottom:2px}
    .fb{height:14px;border-radius:3px}
    .fl{font-size:9px;color:var(--sub);margin-top:3px;white-space:nowrap}
    .hist{width:100%;height:auto;margin-top:10px;display:block}
    .hist .ax{font-size:8px;fill:var(--sub);font-family:-apple-system,system-ui}
    .hist .gl{stroke:var(--sub);stroke-width:.5;opacity:.35}
    .legend{display:flex;flex-wrap:wrap;gap:10px;font-size:11px;color:var(--sub);margin:0 4px 8px}
    .legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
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
    .zoom{cursor:pointer;-webkit-tap-highlight-color:transparent}
    a{color:var(--act)}
    p.nb{margin:8px 4px 0}
    .l{margin:8px 0 0;line-height:1.45}
    .wn{color:var(--wind)}
    .nm{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
    .nm.cl .tg{background:#c0392b;color:#fff}
    .nh{margin:0;display:flex;align-items:center;gap:8px}
    .tg{font-size:12px;font-weight:650;padding:2px 7px;border-radius:5px;background:var(--empty)}
    .nd{margin:3px 0 0;font-size:12px;color:var(--sub);line-height:1.4}
    .nt2{margin:6px 0 0;font-size:13px;line-height:1.45;white-space:pre-line;overflow-wrap:anywhere}
    summary{margin-top:12px;color:var(--act);font-size:15px;padding:8px 0}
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
    .er{flex-basis:100%;font-size:13px;color:var(--sub)}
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
  ${(d.notes || []).map(n => `<p class="stale">${esc(n)}</p>`).join("")}
  ${est ? `<h2>Estimation pour ${esc(d.est.icaoId)}</h2>${hint}<div class="cards">${est}</div>` : ""}
  ${own ? "" : notams}
  <h2>${esc(d.h1)}</h2>${est ? "" : hint}<div class="cards">${metarCards}</div>
  <h2>${esc(d.h2)}</h2>
  <div class="legend">${legend}<span>· liseré du haut = TEMPO / PROB</span><span>· teinte foncée = nuit</span></div>
  <div class="cards">${tafCards}</div>
  ${own ? notams : ""}
  <p style="text-align:center;margin:26px 0 8px"><button id="cc" style="font:inherit;font-size:13px;padding:8px 16px;border-radius:10px;border:1px solid var(--sub);background:transparent;color:var(--sub)">🗑 Vider le cache</button></p>
  </div><div id="pe"></div></div>
  <script>
    var ccArmed = false
    document.getElementById("cc").addEventListener("click", function () {
      if (!ccArmed) { ccArmed = true; this.textContent = "Confirmer : vider le cache ?"; return }
      location.href = "metar-cache://clear"
    })
  </script>
  <script>
    // Texte des graphiques : taille constante à l'écran (iPhone comme iPad), indépendante de la largeur du graphique
    function fitCharts() {
      document.querySelectorAll("svg.hist").forEach(function (s) {
        var k = s.getBoundingClientRect().width / 320
        if (!k) return
        s.querySelectorAll("text").forEach(function (t) { t.style.fontSize = (11 / k) + "px" })
        // Épaisseurs : proportionnelles sur iPhone, environ 2,2 px constants sur iPad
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

// ---------- Vider le cache ----------
// Supprime les dernières données mémorisées (position, bulletins du widget, pistes).
// Le dernier code OACI saisi est conservé.
function clearCache() {
  for (const n of ["metar_last_location.json", "metar_taf_nearest.json", "metar_choix_widget.json", "runways_cache_v2.json", "terrains_fr.json"]) {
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
    if (/^https:/.test(String(req.url))) { Safari.open(String(req.url)); return false }
    return true
  }
}

// ---------- Main ----------
if (config.runsInWidget) {
  Script.setWidget(buildWidget(await getWidgetData()))
} else {
  const choice = await askChoice()
  if (choice) {
    try {
      const data = await getViewData(choice)
      const wv = new WebView()
      attachCacheHandler(wv)
  await wv.loadHTML(buildHTML(data))
      await wv.present(true)
    } catch (e) {
      const err = new Alert()
      err.title = "Données indisponibles"
      err.message = "Impossible de récupérer les données" + (choice.mode !== "icao" && LOC_STATE === "none" ? " : position indisponible. Vérifie Réglages → Confidentialité → Service de localisation → Scriptable." : " (réseau). Réessaie dans un instant.") + (e && e.message ? "\n" + String(e.message).slice(0, 80) : "")
      err.addAction("OK")
      await err.presentAlert()
    }
  }
}
Script.complete()