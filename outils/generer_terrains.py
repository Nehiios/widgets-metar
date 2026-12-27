#!/usr/bin/env python3
"""Fabrique terrains.json : coordonnées et pistes des terrains français (codes LFxx).

Sources :
- SIA (AIP France, Licence Ouverte), qui fait foi : coordonnées des terrains et pistes, seuils décalés compris
  (voir sia.py) ;
- OurAirports (domaine public, https://ourairports.com/data/) pour les noms, ce que le SIA ne donne pas,
  et les terrains qu'il ne publie pas.
Les écarts entre les deux sont écrits dans ecarts.md, jamais corrigés en silence.

Lancé par GitHub le 1er et le 16 du mois (.github/workflows/terrains.yml).
En cas de source illisible ou incomplète, le script échoue et l'ancien fichier reste en place.
"""
import csv
import datetime
import io
import json
import math
import re
import sys
import time
import urllib.request
from pathlib import Path

import sia

SOURCE = "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/"
RACINE = Path(__file__).resolve().parent.parent
SORTIE = RACINE / "terrains.json"
ECARTS = RACINE / "ecarts.md"
MIN_TERRAINS = 380  # environ 435 terrains fin 2025 : nettement moins = source incomplète
MIN_AVEC_PISTES = 370


def telecharger(nom):
    # Un serveur saturé (erreur 503) peut le rester quelques minutes : environ 7 minutes d'essais en tout
    for attente in (10, 30, 60, 120, 180, None):
        try:
            with urllib.request.urlopen(SOURCE + nom, timeout=60) as rep:
                return list(csv.DictReader(io.StringIO(rep.read().decode("utf-8"))))
        except OSError as erreur:
            if attente is None:
                raise
            print(f"{nom} : {erreur}. Nouvel essai dans {attente} s.", flush=True)
            time.sleep(attente)


def nombre(texte):
    try:
        return float(texte)
    except (TypeError, ValueError):
        return None


def ecart(a, b):
    return abs((a - b + 180) % 360 - 180)


def cap_par_seuils(piste):
    """Cap vrai de la première extrémité vers la seconde, d'après les coordonnées des seuils."""
    lat1, lon1, lat2, lon2 = (
        nombre(piste[c])
        for c in ("le_latitude_deg", "le_longitude_deg", "he_latitude_deg", "he_longitude_deg")
    )
    if None in (lat1, lon1, lat2, lon2) or (lat1, lon1) == (lat2, lon2):
        return None
    y = lat2 - lat1
    x = (lon2 - lon1) * math.cos(math.radians((lat1 + lat2) / 2))
    return math.degrees(math.atan2(x, y)) % 360


def positions(piste, lat0, lon0):
    """Position des deux extrémités en mètres (est, nord) par rapport au terrain ; None si absente ou douteuse."""
    bouts = []
    for cote in ("le", "he"):
        lat, lon = nombre(piste[cote + "_latitude_deg"]), nombre(piste[cote + "_longitude_deg"])
        if lat is None or lon is None:
            return None
        bouts.append((
            round((lon - lon0) * 111320 * math.cos(math.radians(lat0))),
            round((lat - lat0) * 111320),
        ))
    # Saisie incohérente : loin du terrain, ou distance entre seuils sans rapport avec la longueur de piste
    mesure = math.dist(*bouts)
    longueur = (nombre(piste["length_ft"]) or 0) * 0.3048
    if mesure < 100 or max(math.hypot(*b) for b in bouts) > 8000:
        return None
    if longueur and not 0.6 <= mesure / longueur <= 1.3:
        return None
    numero = re.match(r"\d+", piste["le_ident"].strip())
    if not numero or ecart(cap_par_seuils(piste), int(numero[0]) * 10) > 15:
        return None
    return bouts


def revetement(piste):
    """« revêtue », « non revêtue », « herbe », ou None si la base ne le dit pas (saisie libre, très variée)."""
    texte = piste["surface"].strip().upper()
    if re.match(r"UN-?PAVED|SAND|GRAVEL|GRE|DIRT|EARTH", texte):
        return "non revêtue"
    if re.match(r"GR[AS]?S|TURF|HERBE|G$", texte):
        return "herbe"
    if re.match(r"ASP|CON|BIT|MAC|PEM|PAVED|HARD|TARMAC", texte):
        return "revêtue"
    return None


def extremites(piste, lat0, lon0):
    """[[nom, cap vrai, est, nord, longueur, revêtement], ...], les deux extrémités d'une piste à la suite.

    Le cap vient de la base, sinon des seuils, sinon du numéro de piste.
    Position en mètres depuis le terrain, longueur en mètres. Ce que la base ne donne pas vaut None ;
    les None de la fin sont retirés.
    """
    calcul = cap_par_seuils(piste)
    resultat = []
    for cote, cap_seuils in (("le", calcul), ("he", None if calcul is None else (calcul + 180) % 360)):
        nom = piste[cote + "_ident"].strip().upper()
        # « H1 », « 08H » : aires pour hélicoptères
        if not re.fullmatch(r"\d{1,2}[LRC]?", nom) or not 1 <= int(re.match(r"\d+", nom)[0]) <= 36:
            continue
        numero = int(re.match(r"\d+", nom)[0]) * 10
        # Un cap à plus de 15° du numéro de piste est une erreur de saisie
        cap = next(
            (c for c in (nombre(piste[cote + "_heading_degT"]), cap_seuils)
             if c is not None and ecart(c, numero) <= 15),
            numero,
        )
        resultat.append([nom, round(cap) % 360 or 360])
    bouts = positions(piste, lat0, lon0)
    longueur = nombre(piste["length_ft"])
    for i, extremite in enumerate(resultat):
        extremite.extend(bouts[i] if bouts and len(resultat) == 2 else (None, None))
        # Moins de 200 m : erreur de saisie
        extremite.extend((round(longueur * 0.3048) if longueur and longueur > 656 else None, revetement(piste)))
        while extremite[-1] is None:
            extremite.pop()
    return resultat


def construire(aeroports, pistes):
    par_terrain = {}
    for p in pistes:
        if p["closed"] != "1" and "WAT" not in p["surface"].upper():
            par_terrain.setdefault(p["airport_ref"], []).append(p)

    terrains = {}
    for a in aeroports:
        code = a["icao_code"] or a["gps_code"] or a["ident"]
        if a["iso_country"] != "FR" or not re.fullmatch(r"LF[A-Z]{2}", code):
            continue
        if a["type"] in ("closed", "heliport", "seaplane_base"):
            continue
        lat, lon = nombre(a["latitude_deg"]), nombre(a["longitude_deg"])
        if lat is None or lon is None:
            continue
        terrains[code] = {
            "nom": a["name"],
            "lat": round(lat, 5),
            "lon": round(lon, 5),
            "pistes": [e for p in par_terrain.get(a["id"], []) for e in extremites(p, lat, lon)],
        }
    return dict(sorted(terrains.items()))


REVETEMENTS_SIA = {
    "revêtue": "revêtue", "béton bitumineux": "revêtue", "enrobé bitumineux": "revêtue", "béton": "revêtue",
    "macadam": "revêtue", "asphalte": "revêtue", "non revêtue": "non revêtue", "gazon": "herbe",
}


def valeur(extremite, indice):
    return extremite[indice] if len(extremite) > indice else None


def pistes_sia(terrain, publiees, ecarts, decalage):
    """Pistes du terrain d'après le SIA, dans l'ordre des paires. Complète « ecarts » par les différences avec la base.

    [[nom, cap vrai, est, nord, longueur, revêtement, seuil décalé, LDA], ...]
    Seuil décalé en mètres depuis l'extrémité (0 : aucun). LDA : longueur utilisable à l'atterrissage, en mètres
    (0 : pas d'atterrissage dans ce sens). « decalage » : position d'OurAirports par rapport à celle du SIA. Ce qui est inconnu vaut None ; les None de la fin sont retirés.
    """
    base = {e[0]: e for e in terrain["pistes"]}
    resultat = []
    for piste in publiees:
        noms = [b["nom"] for b in piste["bouts"]]
        titre = "/".join(noms)
        connues = [base.pop(n, []) for n in noms]
        if not any(connues):
            ecarts.append((titre, "piste absente d'OurAirports : ajoutée"))
        points = [
            b["point"] and [round(x) for x in sia.metres((terrain["lat"], terrain["lon"]), b["point"])]
            for b in piste["bouts"]
        ]
        if not all(points):
            points = None
        elif max(math.hypot(*p) for p in points) > 8000:
            ecarts.append((titre, "extrémités publiées à plus de 8 km du terrain : non retenues"))
            points = None
        longueur, ancienne = piste["longueur"], next((valeur(c, 4) for c in connues if valeur(c, 4)), None)
        if longueur and ancienne and abs(longueur - ancienne) > 30:
            ecarts.append((titre, f"longueur {longueur} m au SIA, {ancienne} m dans OurAirports"))
        sol, ancien = REVETEMENTS_SIA.get(piste["revetement"]), next((valeur(c, 5) for c in connues if valeur(c, 5)), None)
        if sol and ancien and (sol == "revêtue") != (ancien == "revêtue"):
            ecarts.append((titre, f"« {sol} » au SIA, « {ancien} » dans OurAirports"))
        elif sol == "non revêtue" and ancien == "herbe":
            sol = "herbe"  # même chose, en plus précis
        calcul = None
        if points:
            calcul = math.degrees(math.atan2(points[1][0] - points[0][0], points[1][1] - points[0][1])) % 360
        for i, (bout, connue) in enumerate(zip(piste["bouts"], connues)):
            nom, numero = bout["nom"], int(bout["nom"][:2]) * 10
            cap_seuils = None if calcul is None else (calcul + 180 * i) % 360
            cap = next((c for c in (bout["cap"], cap_seuils, valeur(connue, 1)) if c is not None and ecart(c, numero) <= 15), numero)
            cap = round(cap) % 360 or 360
            if connue and ecart(cap, connue[1]) > 3:
                ecarts.append((nom, f"cap vrai {cap}° au SIA, {connue[1]}° dans OurAirports"))
            est, nord = points[i] if points else (None, None)
            if points and valeur(connue, 3) is not None:
                distance = math.dist(points[i], [a + b for a, b in zip(connue[2:4], decalage)])
                if distance > 100:
                    ecarts.append((nom, f"extrémité à {round(distance)} m de celle d'OurAirports"))
            extremite = [nom, cap, est, nord, longueur or ancienne, sol or ancien, bout["decale"], bout["lda"]]
            while extremite[-1] is None:
                extremite.pop()
            resultat.append(extremite)
    for nom in base:
        ecarts.append((nom, "piste d'OurAirports absente du SIA : retirée"))
    return resultat


def completer(terrains, publies, remarques):
    """Remplace les pistes par celles du SIA ; renvoie tous les écarts, par terrain."""
    ecarts = {}
    for code, terrain in terrains.items():
        trouves = []
        if code in publies and publies[code]["pistes"]:
            arp, decalage = publies[code]["arp"], (0, 0)
            if arp:
                decalage = sia.metres(arp, (terrain["lat"], terrain["lon"]))
                if math.hypot(*decalage) > 1000:
                    trouves.append(("", f"position du SIA à {round(math.hypot(*decalage))} m de celle d'OurAirports"))
                terrain["lat"], terrain["lon"] = (round(x, 5) for x in arp)
            terrain["pistes"] = pistes_sia(terrain, publies[code]["pistes"], trouves, decalage)
        else:
            trouves.append(("", "terrain sans piste publiée par le SIA : données d'OurAirports conservées"))
        if trouves:
            ecarts[code] = trouves
    for code in publies:
        if code not in terrains and publies[code]["pistes"]:
            ecarts.setdefault(code, []).append(("", "terrain publié par le SIA, absent d'OurAirports : non ajouté"))
    for code, piste, texte in remarques:
        if code in terrains:
            ecarts.setdefault(code, []).append((piste, texte))
    return dict(sorted(ecarts.items()))


def rapport(terrains, ecarts, edition):
    lignes = [
        "# Écarts entre le SIA et OurAirports",
        "",
        f"Pistes et positions : SIA, AIP France, édition du {edition:%d/%m/%Y}. Page refaite avec `terrains.json`, ne pas la modifier.",
        "",
        "Quand les deux sources diffèrent, c'est la valeur du SIA qui est utilisée.",
        "Une valeur que le SIA publie mais qui se contredit elle-même est laissée vide.",
        "",
    ]
    for code, trouves in ecarts.items():
        nom = f" · {terrains[code]['nom']}" if code in terrains else ""
        lignes.append(f"**{code}**{nom}")
        lignes += [f"- {piste + ' : ' if piste else ''}{texte}" for piste, texte in trouves]
        lignes.append("")
    return "\n".join(lignes)


def main():
    terrains = construire(telecharger("airports.csv"), telecharger("runways.csv"))
    aujourdhui = datetime.datetime.now(datetime.timezone.utc).date()
    edition, publies, remarques = sia.charger(aujourdhui)
    ecarts = completer(terrains, publies, remarques)
    avec_pistes = sum(1 for t in terrains.values() if t["pistes"])
    if len(terrains) < MIN_TERRAINS or avec_pistes < MIN_AVEC_PISTES:
        sys.exit(f"Source incomplète : {len(terrains)} terrains, dont {avec_pistes} avec pistes. Fichier inchangé.")
    lignes = ",\n".join(
        f"  {json.dumps(code)}: {json.dumps(t, ensure_ascii=False, separators=(',', ':'))}"
        for code, t in terrains.items()
    )
    texte = (
        f'{{\n"maj": "{aujourdhui}",\n"sia": "{edition}",\n'
        f'"source": "Pistes et positions : SIA, AIP France (Licence Ouverte). Noms : OurAirports (domaine public)",\n'
        f'"terrains": {{\n{lignes}\n}}\n}}\n'
    )
    json.loads(texte)
    SORTIE.write_text(texte, encoding="utf-8")
    ECARTS.write_text(rapport(terrains, ecarts, edition), encoding="utf-8")
    bouts = [e for t in terrains.values() for e in t["pistes"]]
    print(f"{len(terrains)} terrains, dont {avec_pistes} avec pistes, {len(texte.encode()) // 1024} Ko")
    print(f"Édition du SIA : {edition}. {len(bouts)} sens de piste, dont {sum(bool(valeur(e, 6)) for e in bouts)} avec "
          f"seuil décalé et {sum(valeur(e, 7) is not None for e in bouts)} avec LDA. Écarts sur {len(ecarts)} terrains.")


if __name__ == "__main__":
    main()
