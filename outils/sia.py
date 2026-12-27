"""Pistes publiées par le SIA (AIP France, Licence Ouverte) : seuils, seuils décalés, distances d'atterrissage.

- Index des aérodromes (AD 1.3) : toutes les pistes, avec les coordonnées des extrémités et des seuils décalés.
- Pages AD 2.13 des grands terrains, puis cartes VAC des autres : longueur utilisable à l'atterrissage (LDA).

Le SIA publie une édition tous les 28 jours. Seule l'édition en vigueur est lue.
"""
import datetime
import html
import math
import re
import subprocess
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

SITE = "https://www.sia.aviation-civile.gouv.fr/media/dvd/eAIP_{jour}/"
PAGES = SITE + "FRANCE/AIRAC-{iso}/html/eAIP/FR-{page}-fr-FR.html"
VAC = SITE + "Atlas-VAC/PDF_AIPparSSection/VAC/AD/AD-2.{code}.pdf"
MOIS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()
CYCLE_CONNU = datetime.date(2026, 12, 24)

MIN_TERRAINS = 420  # environ 430 terrains LFxx fin 2026
MAX_ECHECS = 15  # pages ou cartes illisibles tolérées (réseau), au-delà la source est jugée en panne

PISTE = r"(?:0[1-9]|[12]\d|3[0-6])[LRC]?"


def telecharger(url):
    """Contenu de l'adresse, None si la page n'existe pas (404)."""
    for attente in (5, 20, 60, None):
        try:
            requete = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (terrains.json)"})
            with urllib.request.urlopen(requete, timeout=60) as rep:
                return rep.read()
        except urllib.error.HTTPError as erreur:
            if erreur.code == 404:
                return None
            if attente is None:
                raise
        except OSError:
            if attente is None:
                raise
        time.sleep(attente)


def edition(aujourdhui):
    """(date de l'édition en vigueur, index des aérodromes, adresse de base des pages)."""
    ecoulees = (aujourdhui - CYCLE_CONNU).days // 28
    for recul in (0, 1):
        date = CYCLE_CONNU + datetime.timedelta(days=28 * (ecoulees - recul))
        ref = {"jour": f"{date.day:02}_{MOIS[date.month - 1]}_{date.year}", "iso": date.isoformat()}
        contenu = telecharger(PAGES.format(page="AD-1.3", **ref))
        if contenu:
            return date, contenu.decode("utf-8"), ref
    raise RuntimeError("Édition en vigueur introuvable sur le site du SIA")


def nettoyer(page):
    """Retire les valeurs barrées (anciennes) et les attributs de mise en page."""
    page = re.sub(r"<del\b.*?</del>", "", page, flags=re.S)
    return re.sub(r' (?:Visibility|Page-break)="None"', "", page)


def cellules(ligne):
    """Texte de chaque case d'une ligne, découpé aux retours à la ligne."""
    return [
        [re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", m))).strip() for m in re.split(r"<br\s*/>", case)]
        for case in re.findall(r"<td\b[^>]*?(?:/>|>(.*?)</td>)", ligne, re.S)
    ]


def coordonnees(texte):
    m = re.fullmatch(r"(\d+)°(\d+)'([\d.]+)\"([NS]) (\d+)°(\d+)'([\d.]+)\"([EW])", texte)
    if not m:
        return None
    lat = int(m[1]) + int(m[2]) / 60 + float(m[3]) / 3600
    lon = int(m[5]) + int(m[6]) / 60 + float(m[7]) / 3600
    return (lat if m[4] == "N" else -lat, lon if m[8] == "E" else -lon)


def metres(origine, point):
    """(est, nord) en mètres."""
    return (
        (point[1] - origine[1]) * 111320 * math.cos(math.radians(origine[0])),
        (point[0] - origine[0]) * 111320,
    )


def seuil_decale(debut, fin, decale):
    """Distance entre le début de piste et le seuil décalé, None si la position est incohérente."""
    if not debut or not fin:
        return None
    axe, vers = metres(debut, fin), metres(debut, decale)
    total = math.hypot(*axe)
    if not total:
        return None
    le_long = (axe[0] * vers[0] + axe[1] * vers[1]) / total
    de_cote = abs(axe[0] * vers[1] - axe[1] * vers[0]) / total
    return round(le_long) if 0 <= le_long <= 0.7 * total and de_cote <= 30 else None


def lire_index(page):
    """{code: {"arp": (lat, lon), "pistes": [piste, ...]}} ; une piste a deux extrémités (« bouts »)."""
    terrains, code = {}, None
    for ligne in re.findall(r"<tr\b.*?</tr>", nettoyer(page), re.S):
        if "ADHP.TXT_NAME" in ligne:
            cases = cellules(ligne)
            code = None
            # Les hélistations, plus bas dans la page, ont un autre tableau
            if len(cases) == 8 and re.fullmatch(r"LF[A-Z]{2}", cases[0][0]):
                code = cases[0][0]
                terrains[code] = {"arp": coordonnees(cases[3][0]), "pistes": []}
        elif "RWY.TXT_DESIG" in ligne and code:
            noms, taille, caps, seuils, _, decales = cellules(ligne)[:6]
            noms = [n.replace(" ", "").upper() for n in noms]
            if len(noms) != 2 or not all(re.fullmatch(PISTE, n) for n in noms) or taille[-1] == "WATER":
                continue
            m = re.match(r"(\d+) x", taille[0])
            longueur = int(m[1]) if m else None
            points = [coordonnees(t) for t in seuils]
            points += [None] * (2 - len(points))
            mesure = math.hypot(*metres(*points)) if all(points) else None
            # Extrémités sans rapport avec la longueur publiée : on ne sait plus d'où part la piste
            douteux = bool(mesure and longueur and not 0.9 <= mesure / longueur <= 1.1)
            bouts = []
            for i, nom in enumerate(noms):
                texte = decales[i] if i < len(decales) else ""
                cap = re.match(r"[\d.]+", caps[i]) if i < len(caps) else None
                point = coordonnees(texte)
                bouts.append({
                    "nom": nom,
                    "cap": float(cap[0]) if cap else None,
                    "point": points[i],
                    # 0 : piste publiée sans seuil décalé ; None : positions publiées mais inexploitables
                    "decale": None if douteux else 0 if not texte
                    else point and seuil_decale(points[i], points[1 - i], point),
                    "lda": None,
                })
            terrains[code]["pistes"].append({"longueur": longueur, "revetement": taille[-1], "bouts": bouts})
    return terrains


def lda_page(page, code):
    """{piste: LDA} d'après le tableau AD 2.13 (TORA, TODA, ASDA, LDA). 0 : pas d'atterrissage dans ce sens."""
    m = re.search(rf'id="{code}-AD-2\.13"(.*?)id="{code}-AD-2\.14"', page, re.S)
    resultat = {}
    for ligne in re.findall(r"<tr\b.*?</tr>", nettoyer(m[1]) if m else "", re.S):
        cases = [" ".join(c).strip() for c in cellules(ligne)]
        if len(cases) >= 5 and re.fullmatch(PISTE, cases[0].replace(" ", "")):
            nom = cases[0].replace(" ", "")
            valeur = int(cases[4]) if re.fullmatch(r"0|\d{3,4}", cases[4]) else None
            # Deux valeurs pour une même piste (conditions particulières) : aucune n'est retenue
            resultat[nom] = valeur if resultat.get(nom, valeur) == valeur else None
    return resultat


def lda_vac(texte):
    """{piste: LDA} d'après le tableau de la carte VAC : la valeur doit être sous le titre « LDA ».

    « NU » (non utilisable) donne 0 : pas d'atterrissage dans ce sens.
    """
    lignes = texte.replace("\f", "\n").split("\n")
    resultat = {}
    for i, titre in enumerate(lignes):
        voisines = " ".join(lignes[max(0, i - 2):i + 3])
        colonne = re.search(r"\bLDA\b", titre)
        if not colonne or not all(mot in voisines for mot in ("RWY", "QFU", "TODA", "ASDA")):
            continue
        centre = (colonne.start() + colonne.end()) / 2
        for ligne in lignes[i + 1:i + 45]:
            if re.search(r"Aides lumineuses|Lighting|AMDT|DIRCAM|Consignes|©", ligne):
                break
            m = re.match(r"\s*(\d\d ?[LRC]?)\s+\d{3}°?\s", ligne)
            if not m:
                continue
            nom = m[1].replace(" ", "")
            valeurs = [
                0 if v[0] == "NU" else int(v[0])
                for v in re.finditer(r"(?<![\d.,x-])\d{3,4}(?![\d.,x-])|\bNU\b", ligne)
                if v.start() > m.end() - 1 and abs((v.start() + v.end()) / 2 - centre) <= 9
            ]
            valeur = valeurs[0] if len(valeurs) == 1 else None
            resultat[nom] = valeur if resultat.get(nom, valeur) == valeur else None
        if resultat:
            break
    return resultat


def texte_pdf(contenu):
    return subprocess.run(
        ["pdftotext", "-layout", "-", "-"], input=contenu, stdout=subprocess.PIPE, check=True, timeout=60
    ).stdout.decode("utf-8", "replace")


def charger(aujourdhui):
    """(date de l'édition, terrains, remarques sur les valeurs publiées écartées ou manquantes)."""
    date, index, ref = edition(aujourdhui)
    terrains = lire_index(index)
    if len(terrains) < MIN_TERRAINS:
        raise RuntimeError(f"Index du SIA incomplet : {len(terrains)} terrains")
    menu = telecharger(PAGES.format(page="menu", **ref)).decode("utf-8")
    avec_page = set(re.findall(r"FR-AD-2\.(LF[A-Z]{2})-fr-FR\.html", menu))

    def distances(code):
        try:
            if code in avec_page:
                contenu = telecharger(PAGES.format(page="AD-2." + code, **ref))
                return "page AD 2", lda_page(contenu.decode("utf-8"), code) if contenu else {}
            contenu = telecharger(VAC.format(code=code, **ref))
            return "carte VAC", lda_vac(texte_pdf(contenu)) if contenu else {}
        except (OSError, subprocess.SubprocessError) as erreur:
            return "échec", str(erreur)

    remarques, echecs = [], 0
    with ThreadPoolExecutor(4) as taches:
        for code, (origine, lda) in zip(terrains, taches.map(distances, terrains)):
            if origine == "échec":
                echecs += 1
                remarques.append((code, "", f"LDA non lue : {lda}"))
                continue
            for piste in terrains[code]["pistes"]:
                for bout in piste["bouts"]:
                    controler(code, piste, bout, origine, lda.get(bout["nom"]), remarques)
    if echecs > MAX_ECHECS:
        raise RuntimeError(f"{echecs} pages du SIA illisibles")
    return date, terrains, remarques


def controler(code, piste, bout, origine, lda, remarques):
    """Retient la LDA si elle tient dans la piste après le seuil décalé ; signale tout le reste."""
    if bout["decale"] is None:
        remarques.append((code, bout["nom"], "positions des seuils incohérentes : seuil décalé non retenu"))
    if lda is None:
        remarques.append((code, bout["nom"], f"LDA absente ou illisible ({origine})"))
        return
    if lda == 0:
        bout["lda"] = 0
        remarques.append((code, bout["nom"], f"atterrissage non prévu dans ce sens ({origine})"))
        return
    if not piste["longueur"]:
        remarques.append((code, bout["nom"], f"LDA {lda} m non vérifiable, longueur inconnue : non retenue"))
        return
    reste = piste["longueur"] - (bout["decale"] or 0)
    if lda > reste + 30:
        remarques.append((code, bout["nom"], f"LDA publiée {lda} m ({origine}), plus que les {reste} m après le seuil : non retenue"))
        return
    bout["lda"] = lda
    if bout["decale"] is not None and lda < reste - 30:
        remarques.append((code, bout["nom"], f"LDA publiée {lda} m ({origine}), moins que les {reste} m après le seuil : LDA publiée retenue"))
