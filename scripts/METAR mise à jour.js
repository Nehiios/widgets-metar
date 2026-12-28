// Variables used by Scriptable.
// These must be at the very top of the file. Do not edit.
// icon-color: green; icon-glyph: cloud-download-alt;
//
// Mise à jour des widgets METAR, à lancer à la main depuis Scriptable.
// Compare les scripts de l'appareil avec ceux de GitHub, puis les remplace après confirmation.
// Rien n'est écrit si un téléchargement échoue ou si un script reçu est incomplet.

const DEPOT = "https://raw.githubusercontent.com/Nehiios/widgets-metar/main/"
const SCRIPTS = ["METAR proche détail", "METAR choix terrain", "METAR proche", "METAR bulletin", "METAR mise à jour"]

// Dossier des scripts : iCloud ou stockage local, selon le réglage de Scriptable
let fm = FileManager.local()
if (fm.isFileStoredIniCloud(module.filename)) fm = FileManager.iCloud()
const dossier = module.filename.slice(0, module.filename.lastIndexOf("/"))

async function telecharger(chemin) {
  const req = new Request(DEPOT + chemin.split("/").map(encodeURIComponent).join("/"))
  req.timeoutInterval = 20
  const texte = await req.loadString()
  const code = req.response && req.response.statusCode
  if (code !== 200) throw new Error(`${chemin} : erreur ${code}`)
  return texte
}

// Refuse un script tronqué ou qui contient une faute de syntaxe
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
function verifier(nom, code) {
  if (!code.includes("Script.complete()")) throw new Error(`${nom} : fichier incomplet`)
  try { new AsyncFunction(code) } catch (e) { throw new Error(`${nom} : ${e.message}`) }
}

// Même nom sans tenir compte des accents ni des majuscules : « METAR proche detail » = « METAR proche détail »
const cle = nom => nom.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()

// L'icône et la couleur choisies dans Scriptable (3 premières lignes) sont conservées
const ENTETE = /^\/\/ Variables used by Scriptable\.\n\/\/ These must be[^\n]*\n\/\/ icon-color:[^\n]*\n/
function garderIcone(nouveau, ancien) {
  const entete = ancien.match(ENTETE)
  return entete ? nouveau.replace(ENTETE, () => entete[0]) : nouveau
}

async function message(titre, texte, action) {
  const a = new Alert()
  a.title = titre
  a.message = texte
  if (action) a.addAction(action)
  a.addCancelAction(action ? "Annuler" : "OK")
  return (await a.presentAlert()) === 0
}

async function preparer() {
  const codes = await Promise.all(SCRIPTS.map(nom => telecharger(`scripts/${nom}.js`)))
  // Un fichier iCloud pas encore téléchargé apparaît sous la forme « .nom.js.icloud »
  const presents = fm.listContents(dossier).map(f => f.replace(/^\.(.*)\.icloud$/, "$1"))
  const changements = []
  for (const [i, nom] of SCRIPTS.entries()) {
    verifier(nom, codes[i])
    const fichiers = presents.filter(f => cle(f) === cle(nom + ".js"))
    if (!fichiers.length) changements.push({ fichier: nom + ".js", code: codes[i], nouveau: true })
    for (const fichier of fichiers) {
      const chemin = fm.joinPath(dossier, fichier)
      await fm.downloadFileFromiCloud(chemin)
      const ancien = fm.readString(chemin)
      const code = garderIcone(codes[i], ancien)
      if (code !== ancien) changements.push({ fichier, code })
    }
  }
  return changements
}

// Date du fichier des terrains, que GitHub refait seul le 1er et le 16 du mois
async function etatTerrains() {
  try {
    const { maj } = JSON.parse(await telecharger("terrains.json"))
    const date = maj.split("-").reverse().join("/")
    const jours = (Date.now() - Date.parse(maj)) / 86400000
    return jours > 35
      ? `⚠️ Fichier des terrains : pas refait depuis le ${date}. La tâche automatique de GitHub semble arrêtée.`
      : `Fichier des terrains : ${date}.`
  } catch (e) {
    return "Fichier des terrains : date indisponible."
  }
}

let ecrits = 0
try {
  const [changements, terrains] = await Promise.all([preparer(), etatTerrains()])
  if (!changements.length) {
    await message("Tout est à jour", terrains)
  } else {
    const liste = changements.map(c => `• ${c.fichier.replace(/\.js$/, "")}${c.nouveau ? " (nouveau)" : ""}`).join("\n")
    if (await message("Nouvelle version disponible", `${liste}\n\n${terrains}`, "Mettre à jour")) {
      for (const c of changements) {
        fm.writeString(fm.joinPath(dossier, c.fichier), c.code)
        ecrits++
      }
      await message("Mise à jour terminée", "Les widgets l'utiliseront à leur prochain rafraîchissement.")
    }
  }
} catch (e) {
  await message("Mise à jour impossible", `${(e && e.message) || e}\n\n${ecrits ? "Une partie des scripts a été remplacée : relance la mise à jour." : "Tes scripts n'ont pas été modifiés."}`)
}
Script.complete()
