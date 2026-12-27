# widgets-metar

Widgets météo aéronautique (METAR / TAF) pour l'app Scriptable, sur iPhone et iPad.

## Contenu

- `scripts/` : les trois widgets, et « METAR mise à jour » qui les met à jour sur l'appareil.
- `terrains.json` : coordonnées et pistes (caps vrais, longueurs, revêtements) des terrains français. GitHub le refait seul le 1er et le 16 de chaque mois.
- `ecarts.md` : les différences entre les deux sources, et les valeurs laissées vides. Refait en même temps que `terrains.json`.
- `outils/` : le programme qui fabrique ces deux fichiers.

## Mettre à jour les widgets

Dans Scriptable, lancer « METAR mise à jour », puis toucher « Mettre à jour ».

## Source des terrains

- **Pistes et positions des terrains** : [SIA](https://www.sia.aviation-civile.gouv.fr/), AIP France et cartes VAC, qui fait foi, sous [Licence Ouverte](https://www.sia.aviation-civile.gouv.fr/produits-numeriques-en-libre-disposition.html). La date de l'édition utilisée est dans `terrains.json` (`sia`) et en tête de `ecarts.md`. Le SIA ne cautionne pas ces widgets.
- **Noms**, et données des quelques terrains absents du SIA : [OurAirports](https://ourairports.com/data/), domaine public, exactitude non garantie.

Les données sont extraites automatiquement et ne tiennent pas compte des NOTAM : elles ne remplacent pas la documentation officielle.
