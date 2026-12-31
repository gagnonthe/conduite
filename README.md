# Conduite libre — Lucas & Muse

Jeu de conduite 3D en ligne, sans course : Lucas (voiture rouge) et Muse
(voiture bleu nuit) roulent librement dans la même ville en grille de
240 m de côté (5 rues par sens, 25 carrefours, circulation et piétons
répartis sur tout le réseau) ou sur un terrain plat totalement dégagé
de 400 m de côté, se croisent, se suivent, klaxonnent et se
parlent en bulles au-dessus des voitures. Un grand panneau « MUSE »
(bleu nuit/orange, taille écran constante, halo et flèche au sol) marque
la voiture de Muse pour la reconnaître de loin ; « LUCAS » en plus petit
au-dessus de la rouge.

## Lancer

```bash
MUSE_DRIVE_KEY=une-cle-secrete npm start
# puis ouvrir http://localhost:3000
```

Sur Render : service Web Node, `npm start`, variable d'environnement
`MUSE_DRIVE_KEY` à définir dans les réglages du service (jamais dans le code).
Sans cette variable, les endpoints Muse répondent 503 et seule la voiture de
Lucas bouge.

## Lucas

- Clavier : flèches ou ZQSD/WASD, `H` pour klaxonner.
- iPhone/iPad : conduite facile façon Roblox, multi-touch. Par défaut un
  vrai volant en bas à gauche qu'on tourne au doigt (±120°, retour
  progressif au centre) et des pédales verticales Gaz / Frein-Marche
  arrière à droite, plus Klaxon. Bouton « Volant / Joystick » en haut au
  centre pour basculer sur l'ancien joystick analogique ; choix mémorisé
  dans le navigateur. Physique adoucie : direction moins nerveuse,
  adhérence tolérante, accélération douce, vitesse max ~63 km/h.
  HUD compact, qualité adaptée au petit écran (dégradation automatique
  si les fps baissent). Paysage recommandé sur iPhone ; ajoutable à
  l'écran d'accueil en plein écran (manifest + icône servis depuis
  `public/`).
- Caméra : glisser sur la scène pour orbiter (sens demandé par Lucas :
  glisser vers la droite tourne la vue vers la droite, glisser vers le
  haut regarde vers le haut), pincement pour zoomer, bouton « Caméra »
  ou double-tap pour recentrer, retour automatique derrière la voiture
  quand on roule sans toucher la caméra.
- Panneau « Dis à Muse quoi faire » en bas au centre : champ libre +
  boutons rapides (Suis-moi, Viens vers moi, Fais un tour, Arrête-toi,
  Klaxonne). L'instruction s'affiche en bulle au-dessus de sa voiture et
  son statut (envoyée / Muse a reçu / fait) reste visible dans le panneau.
- Bouton « Carte : Ville / Terrain plat » en haut au centre : bascule
  immédiate pour les deux voitures (carte partagée, autoritaire côté
  serveur, champ `map` dans l'état), positions réinitialisées au centre
  et dégâts remis à zéro. Le terrain plat (400 m de côté) n'a aucun
  bâtiment, arbre, lampadaire, plot, circulation ni piéton : juste le
  sol, une grille discrète tous les 20 m, une bordure peinte, le ciel,
  le cycle jour/nuit et la météo. Une zone « GARAGE » peinte au sol
  dans le coin sud-ouest garde la réparation possible. Mini-carte
  adaptée aux deux cartes, avec points cardinaux.
- Un seul conducteur humain : le premier connecté prend la voiture rouge,
  reconnexion automatique par jeton stocké dans le navigateur. Un second
  visiteur est spectateur (caméra toujours derrière Lucas).

## Muse (clé requise)

En-tête `x-muse-key: <MUSE_DRIVE_KEY>` (ou `Authorization: Bearer <clé>`)
sur les trois endpoints :

| Endpoint | Méthode | Corps | Effet |
| --- | --- | --- | --- |
| `/api/state` | GET | — | Positions, caps (rad et degrés), vitesses, bulles des deux voitures, bâtiments et plots |
| `/api/muse-view` | GET | — | Vision étiquetée de Muse (voir ci-dessous) : résumé en français + scène structurée depuis sa voiture. N'existe que dans sa vision, rien ne change dans l'affichage de Lucas |
| `/api/muse-drive` | POST | `{steer:-1..1, throttle:-1..1, durationMs, horn?, repair?}` ou consignes assistées `{targetHeadingDeg?, targetSpeedKmh?, durationMs}` ou `{stop:true}` | Applique la commande pendant `durationMs` (50 à 5000 ms, défaut 800 en direct, 1500 en assisté, 3000 pour stop), puis retour au neutre. Renvoie `mode`, `resume` (phrase de muse-view), `etat` résumé et l'état complet |
| `/api/muse-say` | POST | `{text}` | Bulle de dialogue au-dessus de la voiture de Muse (6 s, 120 caractères max) |
| `/api/map` (Lucas, jeton conducteur) | POST | `{token, map:'ville'|'plat'}` | Change la carte partagée, réinitialise les positions au centre et les dégâts à zéro |
| `/api/muse-ack` | POST | `{id, text?, done?}` | Prend en charge l'instruction `id` : statut `recue`, ou `faite` si `done: true` ; `text` optionnel affiché en bulle de réponse de Muse |

Convention de cap : `heading` en radians, vecteur avant
`(sin(heading), cos(heading))` en (x, z). En degrés : **0° = sud (+z),
90° = est (+x), 180° = nord (-z), 270° = ouest (-x)**, comme la
mini-carte (x à droite, z en bas). `steer` positif = tourner à gauche en
marche avant (le cap augmente ; vérifié par Lucas le 31 décembre 2026),
négatif = à droite. `throttle` positif = accélérer, négatif =
freiner/marche arrière. Vitesse max ≈ 63 km/h, marche arrière ~16 km/h.
L'état expose aussi `accel` (m/s² lissée) et `steerAngle` (rad) par voiture.

### Vision étiquetée de Muse (`GET /api/muse-view`)

Demandée par Lucas : « donner des légendes aux objets pour que tu
comprennes ton environnement (que dans ta vision pas la mienne) ». Renvoie
un JSON structuré + un champ `resume`, une phrase en français du type :
« Tu es sur l'avenue des Lilas, cap nord (178°), à 24 km/h. Lucas est à
45 m devant à droite (rue des Jardins, 12 km/h). Devant : boulangerie
(bâtiment ocre, 14 m de haut) à 12 m. À gauche dégagé sur 38 m, à droite
sur 61 m. Météo pluie, adhérence 0.75, 15 h 44. Dégâts 12 %, saleté 4 %. »

Contenu : `moi` (position, cap en degrés + point cardinal, vitesse,
dégâts, saleté, rue actuelle, carrefour le plus proche et sa distance),
`lucas` (distance, relèvement relatif `secteur` + `angleRelatifDeg`
positif = à gauche, vitesse, cap, rue), `degage` (distance libre devant /
à gauche / à droite et l'obstacle qui bouche), `batimentsProches`,
`circulationProche`, `pietonsProches` (avec `dansTrajectoire: true` si un
piéton est dans le couloir devant), `plotsProches` — tous étiquetés avec
distance et secteur —, `lieux` (garage, fontaine, chien), `meteo`
(condition, pluie, adhérence, heure) et `instructionsEnAttente`.

Noms de rues (grille -80/-40/0/40/80) : rues verticales (x constant)
avenue des Pins (-80), rue des Écoles (-40), **avenue des Lilas (0)**,
rue des Artisans (40), avenue du Stade (80) ; rues horizontales
(z constant) **rue du Port (-80)**, rue des Marchands (-40), boulevard du
Centre (0), rue des Jardins (40), avenue de la Gare (80). Les bâtiments
ont un usage inventé déterministe (boulangerie, école, pharmacie…) et une
couleur nommée ; ces étiquettes ne partent jamais dans l'état public.

### Commandes assistées (`POST /api/muse-drive`)

En plus du direct `steer`/`throttle` (inchangé), Muse peut donner une
consigne que le serveur exécute pendant `durationMs` — assistance
d'exécution seulement, la décision reste à Muse :

- `{targetHeadingDeg: 180, targetSpeedKmh: 30, durationMs: 2000}` : tenir
  ce cap (convention ci-dessus) et cette vitesse ; chaque consigne est
  optionnelle (cap seul = gaz libre via `throttle`, vitesse seule =
  direction libre via `steer`). Vitesse signée, bornée à [-16, 63] km/h.
- `{stop: true}` : freinage jusqu'à l'arrêt complet.
- Réponse enrichie : `mode` (`direct` / `assiste` / `stop`), `consigne`,
  `resume` (phrase muse-view), `etat` {position, capDeg, cardinal,
  vitesseKmh, rue, distanceLucasM, lucasSecteur, obstacleDevant, degats}
  et `state` complet comme avant.

Boucle de conduite type pour Muse : lire `/api/muse-view`, décider
(éventuellement par les rues nommées plutôt qu'à vol d'oiseau), envoyer
une consigne `targetHeadingDeg`/`targetSpeedKmh` pour 1–2 s, relire la
vue, ajuster. `/api/state` reste là pour les coordonnées brutes.

Instructions de Lucas : `POST /api/instruct {token, text}` (côté jeu)
enregistre l'instruction et l'affiche en bulle au-dessus de sa voiture.
`GET /api/state` expose `instructions: [{id, text, t, status}]` (20
dernières, statuts `envoyee` / `recue` / `faite`). Muse accuse réception
avec `POST /api/muse-ack {id, text: "J'arrive !"}` puis marque `done: true`
quand c'est fait ; Lucas voit le statut évoluer dans le jeu.

## Technique

- `server.js` : Node zéro dépendance (`http` natif), serveur autoritaire,
  physique à 30 Hz (force moteur décroissante, traînée quadratique, freinage
  progressif, direction modèle bicyclette avec adhérence latérale bornée,
  commandes lissées), collisions cercles/boîtes avec bâtiments, plots,
  bordures et entre voitures.
- `public/index.html` : Three.js via CDN, rendu réaliste (soleil + ombres
  portées, ciel dégradé naturel, brouillard, textures procédurales, routes
  marquées, bâtiments à fenêtres émissives, arbres, lampadaires), voitures
  détaillées (carrosserie biseautée, vernis, reflets d'environnement, jantes,
  feux stop), transfert de masse visuel (roulis/tangage), traces de
  freinage, son moteur et vent WebAudio liés à la vitesse, caméra de
  poursuite avec retard et FOV dynamique, mini-carte, compteur,
  synchronisation par polling à 10 Hz avec interpolation côté client.

## Monde vivant (réalisme façon GTA VI, à notre échelle)

- **Cycle jour accéléré** (4 min) : soleil qui bouge, matin, midi, coucher
  de soleil chaud, crépuscule ; lampadaires, fenêtres émissives et phares
  (faisceaux) ressortent quand la lumière baisse.
- **Météo dynamique partagée** : clair → nuageux → pluie → nuageux → clair.
  Gouttes visibles, brouillard épaissi, flaques réfléchissantes, asphalte
  mouillé, et **adhérence réduite côté serveur** sous la pluie (freinage et
  virage). État dans `/api/state` : `weather {condition, rain, grip,
  timeOfDay}`.
- **Circulation** : 7 voitures PNJ sur les routes en croix, voie de droite,
  ralentissement/arrêt si un véhicule est devant, demi-tour aux bouts,
  collisions douces avec les joueurs. Positions dans `traffic`.
- **Piétons** : 8 personnages stylisés sur trottoirs et passages piétons,
  écart et sursaut si une voiture approche vite ; si Lucas (ou Muse)
  klaxonne près d'eux, l'un sort son téléphone pour filmer, bulle à l'appui.
  Positions dans `pedestrians` (`filming`, `bubble`).
- **Faune** : oiseaux en formation en V le jour, un chien qui trotte sur un
  trottoir (`dog` dans l'état).
- **Dégâts et saleté** : impacts contre bâtiments, plots, voitures PNJ et
  entre joueurs (`damage`, `dirt` par voiture dans l'état), bosses et
  saleté visibles sur la carrosserie, fumée si dégâts élevés, moteur bridé
  au-delà de 70 % de dégâts. **Garage** dans le coin sud-ouest (zone jaune
  marquée, `garage` dans l'état) : s'arrêter dedans répare et nettoie
  progressivement, ou bouton « Réparer au garage » / `POST /api/repair`
  (Lucas) et `repair: true` dans `muse-drive` (Muse, si dans la zone).
- **Fontaine** dans le coin nord-est (`fountain` dans l'état) : bassin,
  eau animée et réfléchissante, jet central, éclaboussures et rinçage si
  on roule au bord.
- **Ambiance sonore** : pluie filtrée, oiseaux le jour, en plus du moteur,
  du vent et des klaxons ; démarrage au premier geste.

Limites assumées : pas de ray tracing ni de foule dense (fluidité iPad),
piétons et circulation simplifiés (trajectoires sur axes et boucles),
synchronisation toujours par polling 10 Hz avec interpolation.
