# widgets-metar

Widgets météo aéronautique (METAR / TAF) pour l'app Scriptable, sur iPhone et iPad.

## Contenu

- `scripts/` : les trois widgets, et « METAR mise à jour » qui les met à jour sur l'appareil.
- `terrains.json` : coordonnées et pistes (caps vrais, longueurs, revêtements) des terrains français. GitHub le refait seul le 1er et le 16 de chaque mois.
- `outils/generer_terrains.py` : le programme qui fabrique `terrains.json`.

## Mettre à jour les widgets

Dans Scriptable, lancer « METAR mise à jour », puis toucher « Mettre à jour ».

## Source des terrains

[OurAirports](https://ourairports.com/data/), domaine public, exactitude non garantie : ces données ne remplacent pas les cartes VAC officielles.
