# widgets-metar

Widgets météo aéronautique (METAR / TAF) pour l'app Scriptable, sur iPhone et iPad.

## Contenu

- `scripts/` : les trois widgets, « METAR bulletin » (le bulletin du matin), et « METAR mise à jour » qui les met à jour sur l'appareil.
- `terrains.json` : coordonnées et pistes (caps vrais, longueurs, revêtements) des terrains français. GitHub le refait seul le 1er et le 16 de chaque mois.
- `ecarts.md` : les différences entre les deux sources, et les valeurs laissées vides. Refait en même temps que `terrains.json`.
- `outils/` : le programme qui fabrique ces deux fichiers.

## Mettre à jour les widgets

Dans Scriptable, lancer « METAR mise à jour », puis toucher « Mettre à jour ».

## Recevoir le bulletin du matin

Dans l'app Raccourcis, onglet Automatisation : « Heure de la journée », 7h10, tous les jours, « Exécuter immédiatement ». Ajouter l'action Scriptable « Run Script » et choisir « METAR bulletin », avec « Run In App » désactivé. Autoriser les notifications de Scriptable, et sa position.

Le script envoie une notification ; la toucher ouvre le bulletin complet.

- **NOTAM** : [SOFIA-Briefing](https://sofia-briefing.aviation-civile.gouv.fr/) (DGAC / SIA), NOTAM des terrains seulement.
- **TEMSI et WINTEM** : liens vers les cartes de Météo-France. Elles ne sont pas recopiées, leurs conditions d'utilisation ne le permettent pas.
- **Meilleur créneau** : calculé avec le TAF et les pistes, entre maintenant et la fin du jour aéronautique, en gardant le cas le plus défavorable (TEMPO et PROB compris). Il ne tient compte ni des NOTAM, ni des SIGMET, ni de limites personnelles.
- **SIGMET** : NOAA, zones à moins de 150 km.
- **Vent et température en altitude** : prévision des modèles de Météo-France (AROME et ARPEGE), fournie par [Open-Meteo](https://open-meteo.com/) (CC BY 4.0, gratuit pour un usage personnel).

Ce bulletin ne remplace pas le dossier météo et NOTAM officiel avant un vol.

## NOTAM du terrain choisi

Quand un code OACI est saisi, « METAR choix terrain » affiche aussi les NOTAM du terrain, en vigueur ou à venir dans les 24 h, lus sur [SOFIA-Briefing](https://sofia-briefing.aviation-civile.gouv.fr/) (DGAC / SIA). Un aérodrome ou une piste fermés sont signalés en haut de la page. NOTAM du terrain seulement : ni zones, ni itinéraire. Ils ne remplacent pas le dossier officiel avant un vol.

## Terrain sans METAR

« METAR choix terrain » affiche une estimation quand le terrain choisi n'a pas de METAR : vent, visibilité, plafond, température, et la piste la plus favorable au vent estimé. Ce sont des prévisions des modèles de Météo-France au point du terrain, fournies par [Open-Meteo](https://open-meteo.com/) (CC BY 4.0, gratuit pour un usage personnel). Le vent est assez proche des relevés, le plafond est approximatif. La visibilité, que ces modèles ne publient pas, est déduite de l'humidité et peu fiable. Ce n'est pas une observation.

## Source des terrains

- **Pistes et positions des terrains** : [SIA](https://www.sia.aviation-civile.gouv.fr/), AIP France et cartes VAC, qui fait foi, sous [Licence Ouverte](https://www.sia.aviation-civile.gouv.fr/produits-numeriques-en-libre-disposition.html). La date de l'édition utilisée est dans `terrains.json` (`sia`) et en tête de `ecarts.md`. Le SIA ne cautionne pas ces widgets.
- **Noms**, et données des quelques terrains absents du SIA : [OurAirports](https://ourairports.com/data/), domaine public, exactitude non garantie.

Les données sont extraites automatiquement et ne tiennent pas compte des NOTAM : elles ne remplacent pas la documentation officielle.
