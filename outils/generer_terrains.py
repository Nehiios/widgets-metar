#!/usr/bin/env python3
"""Fabrique terrains.json : coordonnées et pistes des terrains français (codes LFxx).

Source : OurAirports (domaine public), https://ourairports.com/data/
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

SOURCE = "https://raw.githubusercontent.com/davidmegginson/ourairports-data/main/"
SORTIE = Path(__file__).resolve().parent.parent / "terrains.json"
MIN_TERRAINS = 380  # environ 435 terrains fin 2025 : nettement moins = source incomplète
MIN_AVEC_PISTES = 370


def telecharger(nom):
    for essai in range(3):
        try:
            with urllib.request.urlopen(SOURCE + nom, timeout=60) as rep:
                return list(csv.DictReader(io.StringIO(rep.read().decode("utf-8"))))
        except OSError:
            if essai == 2:
                raise
            time.sleep(10)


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


def main():
    terrains = construire(telecharger("airports.csv"), telecharger("runways.csv"))
    avec_pistes = sum(1 for t in terrains.values() if t["pistes"])
    if len(terrains) < MIN_TERRAINS or avec_pistes < MIN_AVEC_PISTES:
        sys.exit(f"Source incomplète : {len(terrains)} terrains, dont {avec_pistes} avec pistes. Fichier inchangé.")
    lignes = ",\n".join(
        f"  {json.dumps(code)}: {json.dumps(t, ensure_ascii=False, separators=(',', ':'))}"
        for code, t in terrains.items()
    )
    jour = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
    texte = (
        f'{{\n"maj": "{jour}",\n"source": "OurAirports (domaine public)",\n"terrains": {{\n{lignes}\n}}\n}}\n'
    )
    json.loads(texte)
    SORTIE.write_text(texte, encoding="utf-8")
    print(f"{len(terrains)} terrains, dont {avec_pistes} avec pistes, {len(texte.encode()) // 1024} Ko")


if __name__ == "__main__":
    main()
