// Conduite libre Lucas & Muse — serveur autoritaire, Node zéro dépendance.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MUSE_KEY = process.env.MUSE_DRIVE_KEY || '';
const PUBLIC = path.join(__dirname, 'public');

// ---------- Monde ----------
// Grande ville en grille : 240 m de côté, rues tous les 40 m dans les
// deux sens (5 rues par sens, 25 carrefours), îlots bâtis entre les rues.
const ARENA = 120; // demi-côté de l'arène ville (240 m de côté)
const FLAT_ARENA = 200; // terrain plat : 400 m de côté, totalement dégagé
const ROAD_CENTERS = [-80, -40, 0, 40, 80];
const ROAD_HALF = 7; // demi-largeur d'une rue
const GARAGE = { x: -102, z: 102, w: 17, d: 13 };
const FLAT_GARAGE = { x: -178, z: 178, w: 20, d: 15 }; // rectangle peint au sol, coin sud-ouest
const FOUNTAIN = { x: 102, z: -102, r: 6.4 };
// Carte partagée, autoritaire côté serveur : 'ville' ou 'plat'.
// Lucas et Muse voient toujours la même carte.
let mapMode = 'ville';
const isFlat = () => mapMode === 'plat';
const currentArena = () => (isFlat() ? FLAT_ARENA : ARENA);
const currentGarage = () => (isFlat() ? FLAT_GARAGE : GARAGE);
// Bâtiments : boîtes alignées {x,z,w,d,h,couleur}, générés de façon
// déterministe dans les îlots entre rues (jamais sur une rue, ni sur le
// garage, la fontaine ou les points de départ).
const BUILDINGS = (() => {
  const palette = ['#e8b04b', '#c9553e', '#4b7f9e', '#7a9e4b', '#d97b4f',
    '#8e6bb5', '#4b9e8e', '#c9a13e', '#b5546e', '#5e7fb5', '#a85f38', '#5d8a6b'];
  let seed = 987654321;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const list = [];
  // Centres d'îlots : entre les rues, plus la couronne extérieure.
  const blockCenters = [-101, -60, -20, 20, 60, 101];
  for (const bx of blockCenters) {
    for (const bz of blockCenters) {
      const outer = Math.abs(bx) > 90 || Math.abs(bz) > 90;
      const count = outer ? 1 : 2; // îlots centraux plus denses
      for (let i = 0; i < count; i++) {
        const w = 8 + rnd() * 4.5, d = 8 + rnd() * 4.5;
        const spread = outer ? 3 : 6.2;
        const x = bx + (count === 1 ? 0 : (i === 0 ? -spread : spread)) + (rnd() - 0.5) * 2;
        const z = bz + (count === 1 ? 0 : (i === 0 ? spread : -spread)) + (rnd() - 0.5) * 2;
        // Jamais sur une rue (marge trottoir incluse).
        if (ROAD_CENTERS.some((c) => Math.abs(x - c) < ROAD_HALF + w / 2 + 0.9)) continue;
        if (ROAD_CENTERS.some((c) => Math.abs(z - c) < ROAD_HALF + d / 2 + 0.9)) continue;
        // Ni sur le garage, la fontaine ou les départs des joueurs.
        if (Math.abs(x - GARAGE.x) < GARAGE.w / 2 + w / 2 + 3 &&
            Math.abs(z - GARAGE.z) < GARAGE.d / 2 + d / 2 + 3) continue;
        if (Math.hypot(x - FOUNTAIN.x, z - FOUNTAIN.z) < FOUNTAIN.r + Math.max(w, d) / 2 + 3) continue;
        if (list.some((b) => Math.abs(x - b.x) < (w + b.w) / 2 + 1.2 &&
                             Math.abs(z - b.z) < (d + b.d) / 2 + 1.2)) continue;
        const centerBoost = Math.max(0, 1 - Math.hypot(x, z) / 150);
        list.push({
          x: Math.round(x * 10) / 10, z: Math.round(z * 10) / 10,
          w: Math.round(w), d: Math.round(d),
          h: Math.round(7 + rnd() * 9 + centerBoost * 14),
          color: palette[(rnd() * palette.length) | 0],
        });
      }
    }
  }
  return list;
})();
// Plots : cercles {x,z} — slaloms et ronds-points de plots aux carrefours.
const CONES = [];
for (let i = -2; i <= 2; i++) CONES.push({ x: i * 6, z: -64 });
for (let i = -2; i <= 2; i++) CONES.push({ x: -64, z: i * 6 + 44 });
for (const [cx, cz] of [[40, 40], [-40, -40], [80, -40], [-80, 40]]) {
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    CONES.push({ x: cx + Math.cos(a) * 11, z: cz + Math.sin(a) * 11 });
  }
}

// ---------- Voitures ----------
function makeCar(name, x, z, heading) {
  return {
    name, x, z, heading, speed: 0, steer: 0, throttle: 0,
    // État dynamique interne (inertie moteur, braquage progressif).
    accel: 0, throttleSmooth: 0, steerAngle: 0,
    bubble: '', bubbleUntil: 0, hornAt: 0, lastInputAt: 0,
    damage: 0, dirt: 0, repairing: false, splashAt: 0, lastDamageAt: 0,
  };
}
const cars = {
  lucas: makeCar('Lucas', -12, 8, Math.PI / 2),
  muse: makeCar('Muse', 12, -8, -Math.PI / 2),
};

// ---------- Monde vivant : météo, heure, circulation, piétons ----------
// Cycle jour accéléré (4 min) + météo partagée : Muse voit les deux dans
// /api/state (champ additif weather) et l'adhérence baisse sous la pluie.
const DAY_LENGTH_S = 240;
const worldClock = { startedAt: Date.now(), startHour: 9.5 };
const weather = { condition: 'clair', rain: 0, targetRain: 0, until: Date.now() + 55000 };
function timeOfDay() {
  const elapsed = (Date.now() - worldClock.startedAt) / 1000;
  return (worldClock.startHour + elapsed / DAY_LENGTH_S * 24) % 24;
}
function gripFactor() { return 1 - weather.rain * 0.25; } // pluie = ~25 % d'adhérence en moins (conduite facile façon Roblox)
function stepWeather(dt) {
  const t = Date.now();
  if (t > weather.until) {
    const seq = { clair: ['nuageux', 0.08, 35], nuageux: ['pluie', 1, 55], pluie: ['nuageux', 0.12, 30] };
    // Depuis nuageux on peut aussi revenir au clair.
    let next = seq[weather.condition] || seq.clair;
    if (weather.condition === 'nuageux' && weather.rain > 0.2) next = ['clair', 0, 60];
    weather.condition = next[0];
    weather.targetRain = next[1];
    weather.until = t + (next[2] + Math.random() * 25) * 1000;
  }
  weather.rain += (weather.targetRain - weather.rain) * Math.min(1, dt * 0.25);
  if (weather.rain < 0.01 && weather.targetRain === 0) weather.rain = 0;
}

// Circulation PNJ : répartie sur tout le réseau en grille, voie de droite,
// ralentissement si un véhicule est devant, demi-tour aux extrémités.
const TRAFFIC_COLORS = ['#d9d4c5', '#3e6b8e', '#c98a2d', '#5d7a4a', '#8e4a5a', '#4a4e57', '#b5b0a1', '#2e5e63'];
const traffic = [];
for (let i = 0; i < 14; i++) {
  const horizontal = i % 2 === 0;
  const dir = i % 4 < 2 ? 1 : -1;
  traffic.push({
    id: i, axis: horizontal ? 'x' : 'z', dir,
    road: ROAD_CENTERS[i % ROAD_CENTERS.length],
    pos: -104 + ((i * 37) % 208), lane: dir > 0 ? 3.3 : -3.3,
    speed: 0, cruise: 6.5 + (i % 3) * 1.6,
    color: TRAFFIC_COLORS[i % TRAFFIC_COLORS.length], hornAt: 0,
  });
}
function trafficXY(c) {
  return c.axis === 'x' ? { x: c.pos, z: c.road + c.lane } : { x: c.road + c.lane, z: c.pos };
}
function trafficHeading(c) {
  if (c.axis === 'x') return c.dir > 0 ? Math.PI / 2 : -Math.PI / 2;
  return c.dir > 0 ? 0 : Math.PI;
}
function stepTraffic(dt) {
  if (isFlat()) return; // terrain plat : aucune circulation
  const obstacles = [cars.lucas, cars.muse, ...traffic.map((c) => trafficXY(c))];
  for (const c of traffic) {
    const me = trafficXY(c);
    let desired = c.cruise * (1 - weather.rain * 0.25);
    // Ralentir / s'arrêter si quelque chose est devant, dans la même voie.
    for (const o of obstacles) {
      if (o === me) continue;
      const along = c.axis === 'x' ? (o.x - me.x) * c.dir : (o.z - me.z) * c.dir;
      const lateral = c.axis === 'x' ? Math.abs(o.z - me.z) : Math.abs(o.x - me.x);
      if (along > 0.5 && along < 11 && lateral < 2.1) {
        desired = Math.min(desired, Math.max(0, (along - 4.2) * 1.1));
      }
    }
    c.speed += clamp(desired - c.speed, -5.5 * dt, 2.6 * dt);
    c.pos += c.dir * c.speed * dt;
    if (c.pos > ARENA - 6 || c.pos < -(ARENA - 6)) { // demi-tour au bout, changement de voie
      c.pos = clamp(c.pos, -(ARENA - 6), ARENA - 6);
      c.dir *= -1;
      c.lane = c.dir > 0 ? 3.3 : -3.3;
      c.speed = Math.min(c.speed, 2);
    }
    // Collision douce avec les joueurs : on pousse légèrement, on ralentit.
    for (const player of [cars.lucas, cars.muse]) {
      const dx = player.x - me.x, dz = player.z - me.z;
      const d2 = dx * dx + dz * dz, rr = 2.35;
      if (d2 < rr * rr && d2 > 1e-6) {
        const d = Math.sqrt(d2), push = (rr - d) * 0.55;
        player.x += (dx / d) * push; player.z += (dz / d) * push;
        if (Math.abs(player.speed) > 3) addDamage(player, Math.abs(player.speed) * 0.55);
        player.speed *= 0.62;
        c.speed *= 0.4;
      }
    }
  }
}

// Piétons : boucles trottoirs + traversées aux passages, écart si une
// voiture approche vite, téléphone sorti si Lucas klaxonne près d'eux.
const PED_COLORS = ['#c9553e', '#3e6b8e', '#e8b04b', '#5d7a4a', '#8e6bb5', '#d97b4f', '#4b9e8e', '#b5546e'];
function pedRoute(i) {
  // Boucles de trottoir autour des îlots (décalage 8,2 m du centre des
  // rues) + traversées de carrefours aux passages piétons.
  const S = 8.2;
  const aroundBlock = (x0, x1, z0, z1) => [
    [x0 + S, z0 + S], [x1 - S, z0 + S], [x1 - S, z1 - S], [x0 + S, z1 - S],
  ];
  const crossing = (cx, cz) => [
    [cx - 9.6, cz + 3.8], [cx + 9.6, cz + 3.8], [cx + 9.6, cz - 3.8], [cx - 9.6, cz - 3.8],
  ];
  const routes = [
    aroundBlock(0, 40, 0, 40), aroundBlock(-40, 0, -40, 0),
    aroundBlock(-40, 0, 0, 40), aroundBlock(0, 40, -40, 0),
    crossing(0, 0), crossing(40, -40),
    aroundBlock(40, 80, 0, 40), aroundBlock(-80, -40, -40, 0),
    aroundBlock(0, 40, 40, 80), aroundBlock(-40, 0, -80, -40),
    crossing(-40, 40), crossing(80, 0),
    aroundBlock(40, 80, -80, -40), aroundBlock(-80, -40, 40, 80),
  ];
  return routes[i % routes.length];
}
const pedestrians = [];
for (let i = 0; i < 14; i++) {
  const route = pedRoute(i);
  pedestrians.push({
    id: i, x: route[0][0], z: route[0][1], heading: 0, route, wp: 1,
    speed: 1.05 + (i % 3) * 0.22, phase: i * 1.7, color: PED_COLORS[i % PED_COLORS.length],
    filmingUntil: 0, bubble: '', bubbleUntil: 0, fleeX: 0, fleeZ: 0,
  });
}
const dog = { x: -31.8, z: 8.2, heading: Math.PI / 2, wp: 1, phase: 0,
  route: [[-31.8, 8.2], [-8.2, 8.2], [-8.2, 31.8], [-31.8, 31.8]] };
function stepPedestrians(dt) {
  if (isFlat()) return; // terrain plat : aucun piéton ni chien
  const t = Date.now();
  for (const p of pedestrians) {
    let tx = p.route[p.wp][0], tz = p.route[p.wp][1];
    // S'écarter si une voiture approche vite et près.
    let fleeing = false;
    for (const car of [cars.lucas, cars.muse]) {
      const dx = p.x - car.x, dz = p.z - car.z;
      const d = Math.hypot(dx, dz);
      if (d < 7 && Math.abs(car.speed) > 4) {
        tx = p.x + (dx / (d || 1)) * 6; tz = p.z + (dz / (d || 1)) * 6;
        fleeing = true;
        if (d < 4.5 && t > p.bubbleUntil) { p.bubble = 'Hé, attention !'; p.bubbleUntil = t + 2200; }
      }
    }
    const dx = tx - p.x, dz = tz - p.z, dist = Math.hypot(dx, dz);
    if (!fleeing && dist < 0.6) { p.wp = (p.wp + 1) % p.route.length; continue; }
    const sp = fleeing ? 3.1 : p.speed;
    if (dist > 0.05) {
      p.heading = Math.atan2(dx, dz);
      p.x += (dx / dist) * sp * dt;
      p.z += (dz / dist) * sp * dt;
      p.phase += dt * sp * 3.4;
    }
  }
  // Chien qui trotte sur le trottoir.
  const [tx, tz] = dog.route[dog.wp];
  const dx = tx - dog.x, dz = tz - dog.z, dist = Math.hypot(dx, dz);
  if (dist < 0.7) dog.wp = (dog.wp + 1) % dog.route.length;
  else {
    dog.heading = Math.atan2(dx, dz);
    dog.x += (dx / dist) * 2.3 * dt;
    dog.z += (dz / dist) * 2.3 * dt;
    dog.phase += dt * 9;
  }
}
function hornReaction(car) {
  if (isFlat()) return;
  // Clin d'œil GTA : un piéton proche sort son téléphone pour filmer.
  const t = Date.now();
  let best = null, bestD = 17;
  for (const p of pedestrians) {
    const d = Math.hypot(p.x - car.x, p.z - car.z);
    if (d < bestD) { bestD = d; best = p; }
  }
  if (best) {
    best.filmingUntil = t + 6000;
    best.bubble = 'Je filme, ça va faire le buzz !';
    best.bubbleUntil = t + 3500;
    best.heading = Math.atan2(car.x - best.x, car.z - best.z);
  }
}

// Dégâts et saleté des voitures joueurs + réparation au garage.
function addDamage(car, amount) {
  const t = Date.now();
  if (t - (car.lastDamageAt || 0) < 350) return;
  car.lastDamageAt = t;
  car.damage = clamp((car.damage || 0) + amount, 0, 100);
}
function inGarage(car) {
  const g = currentGarage();
  return Math.abs(car.x - g.x) < g.w / 2 && Math.abs(car.z - g.z) < g.d / 2;
}
function stepCarCondition(car, dt) {
  car.damage = car.damage || 0;
  car.dirt = car.dirt || 0;
  // Saleté progressive en roulant, la pluie rince doucement.
  car.dirt = clamp(car.dirt + Math.abs(car.speed) * dt * 0.16 - weather.rain * dt * 2.2, 0, 100);
  // Fontaine (ville uniquement) : éclaboussures et rinçage.
  const fd = Math.hypot(car.x - FOUNTAIN.x, car.z - FOUNTAIN.z);
  if (!isFlat() && fd < FOUNTAIN.r + 0.8 && Math.abs(car.speed) > 1.2) {
    car.splashAt = Date.now();
    car.dirt = clamp(car.dirt - dt * 26, 0, 100);
    car.speed *= (1 - dt * 1.15);
  }
  // Garage : réparation et nettoyage quand on est arrêté dans la zone,
  // ou sur demande explicite (bouton / commande repair).
  car.repairing = inGarage(car) && Math.abs(car.speed) < 1.2 && (car.damage > 0.2 || car.dirt > 0.2);
  if (car.repairing) {
    car.damage = clamp(car.damage - dt * 26, 0, 100);
    car.dirt = clamp(car.dirt - dt * 34, 0, 100);
  }
  // Dégâts élevés : moteur qui souffre un peu.
  if (car.damage > 70) car.speed = clamp(car.speed, MAX_REVERSE, MAX_SPEED * 0.62);
}


// Joueur humain : premier connecté = Lucas, reconnexion par jeton.
let lucasToken = null;
let lucasSeenAt = 0;
let museCommandUntil = 0;
let museLastCommandAt = 0;
// Assistance d'exécution pour Muse : tenir un cap et/ou une vitesse
// pendant une durée. La décision reste à Muse, le serveur ne fait que
// convertir la consigne en direction/gaz à chaque pas de physique.
let museAssist = null; // {until, targetHeadingRad, targetSpeedKmh, stop}

// Changement de carte : positions réinitialisées proprement au centre,
// dégâts et saleté remis à zéro, commandes coupées.
function setMap(next) {
  mapMode = next === 'plat' ? 'plat' : 'ville';
  const reset = (car, x, z, heading) => {
    car.x = x; car.z = z; car.heading = heading;
    car.speed = 0; car.steer = 0; car.throttle = 0;
    car.accel = 0; car.throttleSmooth = 0; car.steerAngle = 0;
    car.damage = 0; car.dirt = 0; car.repairing = false;
  };
  reset(cars.lucas, -12, 8, Math.PI / 2);
  reset(cars.muse, 12, -8, -Math.PI / 2);
  museAssist = null;
  museCommandUntil = 0;
  const label = isFlat() ? 'Terrain plat !' : 'Retour en ville !';
  cars.lucas.bubble = label; cars.lucas.bubbleUntil = now() + 4000;
  return mapMode;
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const now = () => Date.now();

// ---------- Physique (arcade réaliste) ----------
// Modèle longitudinal : force moteur décroissante avec la vitesse, traînée
// aérodynamique quadratique, résistance au roulement, freinage progressif,
// marche arrière limitée. Direction : modèle bicyclette (empattement +
// angle de braquage), braquage max réduit à haute vitesse pour l'adhérence,
// commandes lissées (inertie moteur et volant) pour éviter les à-coups.
const MAX_SPEED = 17.5;        // ~63 km/h, raisonnable en ville
const MAX_REVERSE = -4.5;      // ~16 km/h en marche arrière
const ENGINE_FORCE = 7.2;      // accélération douce au démarrage (m/s²)
const BRAKE_FORCE = 9.5;       // freinage efficace et prévisible (m/s²)
const WHEELBASE = 2.7;         // empattement (m)
function stepCar(car, dt) {
  // Lissage des commandes : le moteur et le volant ne répondent pas instantanément.
  const throttleRate = car.throttle > car.throttleSmooth ? 2.1 : 6.0; // gaz progressif, relâcher net
  car.throttleSmooth += clamp(car.throttle - car.throttleSmooth, -throttleRate * dt, throttleRate * dt);
  const t = car.throttleSmooth;
  const v = car.speed;
  let a = 0;
  if (t > 0) {
    // Couple moteur : fort au départ, s'essouffle vers la vitesse max.
    const falloff = clamp(1 - Math.max(0, v) / (MAX_SPEED * 1.35), 0.15, 1);
    a += ENGINE_FORCE * t * falloff * (0.72 + gripFactor() * 0.28);
  } else if (t < 0) {
    if (v > 0.4) a += BRAKE_FORCE * t * (0.75 + gripFactor() * 0.25);      // freinage, peu sensible à la pluie
    else a += ENGINE_FORCE * 0.42 * t * clamp(1 - Math.abs(v) / 8, 0.3, 1); // marche arrière douce, enclenchée à l'arrêt en maintenant frein
  }
  // Traînée aéro (quadratique) + roulement (linéaire) + frein moteur au lever de pied.
  a -= 0.008 * v * Math.abs(v) + 0.08 * v;
  if (Math.abs(t) < 0.05 && Math.abs(v) > 0.4) a -= Math.sign(v) * 0.9;
  car.accel += (a - car.accel) * Math.min(1, dt * 8); // accélération lissée (affichage/transfert de masse)
  car.speed += a * dt;
  if (Math.abs(car.speed) < 0.05 && Math.abs(t) < 0.05) car.speed = 0;
  car.speed = clamp(car.speed, MAX_REVERSE, MAX_SPEED);

  // Direction : angle de braquage progressif, réduit avec la vitesse (adhérence).
  const maxSteer = 0.52 / (1 + Math.abs(car.speed) * 0.075); // ~30° à l'arrêt, ~17° à 36 km/h, ~13° à fond : moins nerveux
  const targetAngle = car.steer * maxSteer;
  // Braquage progressif, retour au centre un peu plus vif (naturel, sans à-coup).
  const steerRate = Math.abs(targetAngle) < Math.abs(car.steerAngle) ? 3.4 : 2.6;
  car.steerAngle += clamp(targetAngle - car.steerAngle, -steerRate * dt, steerRate * dt);
  if (Math.abs(car.speed) > 0.03) {
    // Modèle bicyclette : yaw = v / empattement * tan(angle), borné par l'adhérence latérale.
    let yawRate = (car.speed / WHEELBASE) * Math.tan(car.steerAngle);
    const maxYaw = 6.2 * (0.7 + gripFactor() * 0.3) / Math.max(3, Math.abs(car.speed)); // adhérence latérale tolérante : pas de tête-à-queue
    yawRate = clamp(yawRate, -maxYaw, maxYaw);
    // Assistance discrète façon Roblox : à basse vitesse et petit braquage,
    // la trajectoire se stabilise au lieu de zigzaguer.
    if (Math.abs(car.speed) < 6 && Math.abs(car.steer) < 0.25) yawRate *= 0.55;
    car.heading += yawRate * dt;
  }
  car.x += Math.sin(car.heading) * car.speed * dt;
  car.z += Math.cos(car.heading) * car.speed * dt;
  collide(car);
}
function collide(car) {
  const r = 1.15;
  const A = currentArena();
  car.x = clamp(car.x, -A + r, A - r);
  car.z = clamp(car.z, -A + r, A - r);
  if (isFlat()) return; // terrain plat : aucune collision d'obstacle
  for (const b of BUILDINGS) {
    const dx = car.x - clamp(car.x, b.x - b.w / 2, b.x + b.w / 2);
    const dz = car.z - clamp(car.z, b.z - b.d / 2, b.z + b.d / 2);
    const d2 = dx * dx + dz * dz;
    if (d2 < r * r) {
      if (d2 > 1e-6) {
        const d = Math.sqrt(d2);
        car.x += (dx / d) * (r - d); car.z += (dz / d) * (r - d);
      } else {
        car.x = b.x + b.w / 2 + r;
      }
      if (Math.abs(car.speed) > 3.2) addDamage(car, Math.abs(car.speed) * 1.15);
      car.speed *= 0.35;
    }
  }
  for (const c of CONES) {
    const dx = car.x - c.x, dz = car.z - c.z, rr = r + 0.35, d2 = dx * dx + dz * dz;
    if (d2 < rr * rr && d2 > 1e-6) {
      const d = Math.sqrt(d2);
      car.x += (dx / d) * (rr - d); car.z += (dz / d) * (rr - d);
      if (Math.abs(car.speed) > 6) addDamage(car, 1.6);
      car.speed *= 0.7;
    }
  }
}
function collideCars() {
  const a = cars.lucas, b = cars.muse, rr = 2.3;
  const dx = b.x - a.x, dz = b.z - a.z, d2 = dx * dx + dz * dz;
  if (d2 < rr * rr && d2 > 1e-6) {
    const d = Math.sqrt(d2), push = (rr - d) / 2, ux = dx / d, uz = dz / d;
    a.x -= ux * push; a.z -= uz * push;
    b.x += ux * push; b.z += uz * push;
    const impact = Math.abs(a.speed - b.speed) + Math.max(Math.abs(a.speed), Math.abs(b.speed)) * 0.4;
    if (impact > 3.4) { addDamage(a, impact * 0.8); addDamage(b, impact * 0.8); }
    const s = (a.speed + b.speed) / 2;
    a.speed = s * 0.6; b.speed = s * 0.6;
  }
}
setInterval(() => {
  const dt = 1 / 30;
  if (now() - lucasSeenAt > 4000) { cars.lucas.throttle = 0; cars.lucas.steer = 0; }
  if (now() > museCommandUntil) { cars.muse.throttle = 0; cars.muse.steer = 0; museAssist = null; }
  else if (museAssist) applyMuseAssist();
  stepWeather(dt);
  stepCar(cars.lucas, dt);
  stepCar(cars.muse, dt);
  collideCars();
  stepTraffic(dt);
  stepPedestrians(dt);
  stepCarCondition(cars.lucas, dt);
  stepCarCondition(cars.muse, dt);
}, 1000 / 30);

// ---------- Instructions de Lucas pour Muse ----------
// File des 20 dernières instructions envoyées depuis le jeu. Statuts :
// 'envoyee' -> 'recue' (Muse a pris en charge) -> 'faite'.
const instructions = [];
let nextInstructionId = 1;

// ---------- Vision étiquetée de Muse (que dans sa vision, pas celle de Lucas) ----------
// Description sémantique de la scène depuis la voiture de Muse, pour
// qu'un modèle de langage comprenne son environnement : rues nommées,
// bâtiments étiquetés, relèvements relatifs, distances dégagées.
// Convention : cap 0° = sud (+z), 90° = est (+x), 180° = nord (-z),
// 270° = ouest (-x), comme la mini-carte (x à droite, z en bas).
const STREET_NAMES_X = { '-80': 'avenue des Pins', '-40': 'rue des Écoles', '0': 'avenue des Lilas', '40': 'rue des Artisans', '80': 'avenue du Stade' };
const STREET_NAMES_Z = { '-80': 'rue du Port', '-40': 'rue des Marchands', '0': 'boulevard du Centre', '40': 'rue des Jardins', '80': 'avenue de la Gare' };
const BUILDING_USES = ['boulangerie', 'école', 'pharmacie', 'librairie', 'café', 'mairie annexe',
  'gymnase', 'supérette', 'atelier de réparation', 'bibliothèque', 'restaurant', 'immeuble de bureaux',
  'clinique', 'marché couvert', 'cinéma', 'hôtel', 'garage associatif', 'crèche'];
const COLOR_NAMES = { '#e8b04b': 'ocre', '#c9553e': 'rouge brique', '#4b7f9e': 'bleu', '#7a9e4b': 'vert',
  '#d97b4f': 'orange', '#8e6bb5': 'violet', '#4b9e8e': 'turquoise', '#c9a13e': 'jaune moutarde',
  '#b5546e': 'rose foncé', '#5e7fb5': 'bleu clair', '#a85f38': 'brun', '#5d8a6b': 'vert sauge' };
BUILDINGS.forEach((b, i) => {
  b.label = `${BUILDING_USES[(i * 7 + 3) % BUILDING_USES.length]} (bâtiment ${COLOR_NAMES[b.color] || ''}, ${b.h} m de haut)`.replace('  ', ' ');
});
const normAngle = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const headingDegOf = (h) => ((h * 180 / Math.PI) % 360 + 360) % 360;
function cardinalOf(deg) {
  const names = ['sud', 'sud-est', 'est', 'nord-est', 'nord', 'nord-ouest', 'ouest', 'sud-ouest'];
  return names[Math.round(deg / 45) % 8];
}
function nearestRoad(v) {
  let best = ROAD_CENTERS[0];
  for (const c of ROAD_CENTERS) if (Math.abs(v - c) < Math.abs(v - best)) best = c;
  return best;
}
function streetAt(x, z) {
  const rx = nearestRoad(x), rz = nearestRoad(z);
  const onX = Math.abs(x - rx) <= ROAD_HALF + 1.5;
  const onZ = Math.abs(z - rz) <= ROAD_HALF + 1.5;
  if (onX && onZ) return { nom: `carrefour ${STREET_NAMES_X[rx]} / ${STREET_NAMES_Z[rz]}`, rueVerticale: STREET_NAMES_X[rx], rueHorizontale: STREET_NAMES_Z[rz], carrefour: true };
  if (onX) return { nom: STREET_NAMES_X[rx], rueVerticale: STREET_NAMES_X[rx], carrefour: false };
  if (onZ) return { nom: STREET_NAMES_Z[rz], rueHorizontale: STREET_NAMES_Z[rz], carrefour: false };
  return { nom: `hors rue, entre ${STREET_NAMES_X[rx]} et ${STREET_NAMES_Z[rz]}`, carrefour: false };
}
function relativeBearing(from, tx, tz) {
  // Angle relatif en degrés : 0 = devant, positif = à gauche, négatif = à droite.
  const dx = tx - from.x, dz = tz - from.z;
  const dist = Math.hypot(dx, dz);
  const diff = normAngle(Math.atan2(dx, dz) - from.heading) * 180 / Math.PI;
  const a = Math.abs(diff);
  const cote = diff > 0 ? 'gauche' : 'droite';
  let secteur;
  if (a <= 30) secteur = 'devant';
  else if (a <= 75) secteur = `devant à ${cote}`;
  else if (a <= 105) secteur = `à ${cote}`;
  else if (a <= 150) secteur = `derrière à ${cote}`;
  else secteur = 'derrière';
  return { distanceM: +dist.toFixed(1), angleRelatifDeg: +diff.toFixed(0), secteur };
}
function clearDistance(from, headingRad, maxDist = isFlat() ? 420 : 90) {
  // Distance dégagée dans une direction avant obstacle (bâtiment, plot,
  // voiture de Lucas, circulation, bord de l'arène).
  const step = 0.5, r = 1.15;
  const A = currentArena();
  const sx = Math.sin(headingRad), sz = Math.cos(headingRad);
  for (let d = step; d <= maxDist; d += step) {
    const x = from.x + sx * d, z = from.z + sz * d;
    if (Math.abs(x) > A - r || Math.abs(z) > A - r) return { distanceM: +d.toFixed(1), obstacle: isFlat() ? 'bord du terrain' : "bord de l'arène" };
    if (isFlat()) {
      if (Math.hypot(x - cars.lucas.x, z - cars.lucas.z) < 2.3) {
        return { distanceM: +d.toFixed(1), obstacle: 'voiture de Lucas' };
      }
      continue;
    }
    for (const b of BUILDINGS) {
      if (Math.abs(x - b.x) < b.w / 2 + r && Math.abs(z - b.z) < b.d / 2 + r) {
        return { distanceM: +d.toFixed(1), obstacle: b.label };
      }
    }
    for (const c of CONES) {
      if (Math.hypot(x - c.x, z - c.z) < r + 0.35) return { distanceM: +d.toFixed(1), obstacle: 'plot de chantier' };
    }
    if (Math.hypot(x - cars.lucas.x, z - cars.lucas.z) < 2.3) {
      return { distanceM: +d.toFixed(1), obstacle: 'voiture de Lucas' };
    }
    for (const c of traffic) {
      const xy = trafficXY(c);
      if (Math.hypot(x - xy.x, z - xy.z) < 2.35) return { distanceM: +d.toFixed(1), obstacle: 'voiture de circulation' };
    }
  }
  return { distanceM: maxDist, obstacle: null };
}
function museView() {
  const m = cars.muse, l = cars.lucas;
  if (isFlat()) {
    // Terrain plat : pas de rues ni bâtiments inventés, dégagé partout.
    const capDeg = headingDegOf(m.heading);
    const lucasRel = relativeBearing(m, l.x, l.z);
    const devant = clearDistance(m, m.heading);
    const gauche = clearDistance(m, m.heading + Math.PI / 2);
    const droite = clearDistance(m, m.heading - Math.PI / 2);
    const heure = timeOfDay();
    const heureTxt = `${Math.floor(heure)} h ${String(Math.floor((heure % 1) * 60)).padStart(2, '0')}`;
    const resume =
      `Terrain plat (400 m de côté, aucun obstacle), cap ${cardinalOf(capDeg)} (${Math.round(capDeg)}°), ` +
      `à ${Math.round(Math.abs(m.speed) * 3.6)} km/h. Lucas est à ${Math.round(lucasRel.distanceM)} m ${lucasRel.secteur}` +
      ` (${Math.round(Math.abs(l.speed) * 3.6)} km/h). ` +
      `Devant : ${devant.obstacle ? `${devant.obstacle} à ${Math.round(devant.distanceM)} m` : `dégagé sur ${Math.round(devant.distanceM)} m`}. ` +
      `À gauche dégagé sur ${Math.round(gauche.distanceM)} m, à droite sur ${Math.round(droite.distanceM)} m. ` +
      `Météo ${weather.condition}, adhérence ${gripFactor().toFixed(2)}, ${heureTxt}. ` +
      `Dégâts ${Math.round(m.damage || 0)} %, saleté ${Math.round(m.dirt || 0)} %.`;
    return {
      resume,
      carte: 'plat',
      conventionCap: '0° = sud (+z), 90° = est (+x), 180° = nord (-z), 270° = ouest (-x) ; angleRelatifDeg positif = à gauche, négatif = à droite',
      moi: {
        position: { x: +m.x.toFixed(1), z: +m.z.toFixed(1) },
        capDeg: +capDeg.toFixed(0), cardinal: cardinalOf(capDeg),
        vitesseKmh: Math.round(m.speed * 3.6),
        degats: Math.round(m.damage || 0), salete: Math.round(m.dirt || 0),
        rue: { nom: 'terrain plat', carrefour: false },
        carrefourLePlusProche: null,
        dansGarage: inGarage(m),
      },
      lucas: {
        ...lucasRel,
        vitesseKmh: Math.round(l.speed * 3.6),
        capDeg: +headingDegOf(l.heading).toFixed(0),
        cardinal: cardinalOf(headingDegOf(l.heading)),
        rue: 'terrain plat',
        connecte: now() - lucasSeenAt < 4000,
      },
      degage: { devant, gauche, droite },
      batimentsProches: [],
      circulationProche: [],
      pietonsProches: [],
      plotsProches: [],
      lieux: {
        garage: { label: 'zone garage peinte au sol (réparation, coin sud-ouest)', ...relativeBearing(m, FLAT_GARAGE.x, FLAT_GARAGE.z) },
        fontaine: null,
        chien: null,
      },
      meteo: { condition: weather.condition, pluie: +weather.rain.toFixed(2), adherence: +gripFactor().toFixed(2), heure: heureTxt },
      instructionsEnAttente: instructions.filter((i) => i.status === 'envoyee')
        .map((i) => ({ id: i.id, text: i.text })),
    };
  }
  const capDeg = headingDegOf(m.heading);
  const rue = streetAt(m.x, m.z);
  const rx = nearestRoad(m.x), rz = nearestRoad(m.z);
  const lucasRel = relativeBearing(m, l.x, l.z);
  const devant = clearDistance(m, m.heading);
  const gauche = clearDistance(m, m.heading + Math.PI / 2);
  const droite = clearDistance(m, m.heading - Math.PI / 2);
  const batiments = BUILDINGS
    .map((b) => ({ label: b.label, ...relativeBearing(m, b.x, b.z) }))
    .filter((b) => b.distanceM < 55)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 6);
  const circulation = traffic
    .map((c) => { const xy = trafficXY(c); return { label: 'voiture de circulation', vitesseKmh: Math.round(c.speed * 3.6), ...relativeBearing(m, xy.x, xy.z) }; })
    .filter((c) => c.distanceM < 45)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 5);
  const pietons = pedestrians
    .map((p) => {
      const rel = relativeBearing(m, p.x, p.z);
      // Dans la trajectoire : devant, couloir latéral étroit.
      const along = (p.x - m.x) * Math.sin(m.heading) + (p.z - m.z) * Math.cos(m.heading);
      const lateral = Math.abs((p.x - m.x) * Math.cos(m.heading) - (p.z - m.z) * Math.sin(m.heading));
      return { label: 'piéton', ...rel, dansTrajectoire: along > 0 && along < 22 && lateral < 2.6 };
    })
    .filter((p) => p.distanceM < 35)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 5);
  const plots = CONES
    .map((c) => ({ label: 'plot de chantier', ...relativeBearing(m, c.x, c.z) }))
    .filter((c) => c.distanceM < 25)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 4);
  const heure = timeOfDay();
  const heureTxt = `${Math.floor(heure)} h ${String(Math.floor((heure % 1) * 60)).padStart(2, '0')}`;
  const alertePieton = pietons.find((p) => p.dansTrajectoire);
  const surRue = rue.carrefour ? `au ${rue.nom}`
    : rue.nom.startsWith('hors') ? rue.nom
    : rue.nom.startsWith('avenue') ? `sur l'${rue.nom}`
    : rue.nom.startsWith('boulevard') ? `sur le ${rue.nom}`
    : `sur la ${rue.nom}`;
  const resume =
    `Tu es ${surRue}, cap ${cardinalOf(capDeg)} (${Math.round(capDeg)}°), ` +
    `à ${Math.round(Math.abs(m.speed) * 3.6)} km/h. Lucas est à ${Math.round(lucasRel.distanceM)} m ${lucasRel.secteur}` +
    ` (${streetAt(l.x, l.z).nom}, ${Math.round(Math.abs(l.speed) * 3.6)} km/h). ` +
    `Devant : ${devant.obstacle ? `${devant.obstacle} à ${Math.round(devant.distanceM)} m` : `dégagé sur ${Math.round(devant.distanceM)} m`}. ` +
    `À gauche dégagé sur ${Math.round(gauche.distanceM)} m, à droite sur ${Math.round(droite.distanceM)} m. ` +
    (alertePieton ? `Attention, piéton dans ta trajectoire à ${Math.round(alertePieton.distanceM)} m ! ` : '') +
    `Météo ${weather.condition}, adhérence ${gripFactor().toFixed(2)}, ${heureTxt}. ` +
    `Dégâts ${Math.round(m.damage || 0)} %, saleté ${Math.round(m.dirt || 0)} %.`;
  return {
    resume,
    carte: 'ville',
    conventionCap: '0° = sud (+z), 90° = est (+x), 180° = nord (-z), 270° = ouest (-x) ; angleRelatifDeg positif = à gauche, négatif = à droite',
    moi: {
      position: { x: +m.x.toFixed(1), z: +m.z.toFixed(1) },
      capDeg: +capDeg.toFixed(0), cardinal: cardinalOf(capDeg),
      vitesseKmh: Math.round(m.speed * 3.6),
      degats: Math.round(m.damage || 0), salete: Math.round(m.dirt || 0),
      rue,
      carrefourLePlusProche: {
        rues: `${STREET_NAMES_X[rx]} / ${STREET_NAMES_Z[rz]}`,
        distanceM: +Math.hypot(m.x - rx, m.z - rz).toFixed(1),
        ...relativeBearing(m, rx, rz),
      },
      dansGarage: inGarage(m),
    },
    lucas: {
      ...lucasRel,
      vitesseKmh: Math.round(l.speed * 3.6),
      capDeg: +headingDegOf(l.heading).toFixed(0),
      cardinal: cardinalOf(headingDegOf(l.heading)),
      rue: streetAt(l.x, l.z).nom,
      connecte: now() - lucasSeenAt < 4000,
    },
    degage: { devant, gauche, droite },
    batimentsProches: batiments,
    circulationProche: circulation,
    pietonsProches: pietons,
    plotsProches: plots,
    lieux: {
      garage: { label: 'garage (réparation)', ...relativeBearing(m, GARAGE.x, GARAGE.z) },
      fontaine: { label: 'fontaine', ...relativeBearing(m, FOUNTAIN.x, FOUNTAIN.z) },
      chien: { label: 'chien sur le trottoir', ...relativeBearing(m, dog.x, dog.z) },
    },
    meteo: { condition: weather.condition, pluie: +weather.rain.toFixed(2), adherence: +gripFactor().toFixed(2), heure: heureTxt },
    instructionsEnAttente: instructions.filter((i) => i.status === 'envoyee')
      .map((i) => ({ id: i.id, text: i.text })),
  };
}
function applyMuseAssist() {
  const m = cars.muse, a = museAssist;
  if (a.targetHeadingRad !== null && a.targetHeadingRad !== undefined) {
    const diff = normAngle(a.targetHeadingRad - m.heading);
    m.steer = clamp(diff * 1.9, -1, 1); // steer positif = gauche = cap qui augmente
  }
  if (a.stop) {
    m.throttle = m.speed > 0.35 ? -1 : (m.speed < -0.35 ? 0.7 : 0);
    if (Math.abs(m.speed) <= 0.35) { m.throttle = 0; museAssist = null; museCommandUntil = 0; }
  } else if (a.targetSpeedKmh !== null && a.targetSpeedKmh !== undefined) {
    const errKmh = a.targetSpeedKmh - m.speed * 3.6;
    m.throttle = clamp(errKmh / 9, -1, 1);
    if (Math.abs(errKmh) < 0.8) m.throttle = 0;
  }
}
function museDriveSummary() {
  const m = cars.muse, l = cars.lucas;
  const capDeg = headingDegOf(m.heading);
  return {
    position: { x: +m.x.toFixed(1), z: +m.z.toFixed(1) },
    capDeg: +capDeg.toFixed(0), cardinal: cardinalOf(capDeg),
    vitesseKmh: Math.round(m.speed * 3.6),
    rue: isFlat() ? 'terrain plat' : streetAt(m.x, m.z).nom,
    distanceLucasM: +Math.hypot(l.x - m.x, l.z - m.z).toFixed(1),
    lucasSecteur: relativeBearing(m, l.x, l.z).secteur,
    obstacleDevant: clearDistance(m, m.heading),
    degats: Math.round(m.damage || 0),
  };
}

// ---------- État public ----------
function publicState() {
  const t = now();
  const fmt = (c) => ({
    name: c.name,
    x: +c.x.toFixed(2), z: +c.z.toFixed(2),
    heading: +c.heading.toFixed(3),
    headingDeg: +(((c.heading * 180 / Math.PI) % 360 + 360) % 360).toFixed(1),
    speed: +c.speed.toFixed(2),
    speedKmh: Math.round(Math.abs(c.speed) * 3.6),
    steer: c.steer, throttle: c.throttle,
    accel: +c.accel.toFixed(2), steerAngle: +c.steerAngle.toFixed(3),
    bubble: t < c.bubbleUntil ? c.bubble : '',
    hornAt: c.hornAt,
    damage: Math.round(c.damage || 0), dirt: Math.round(c.dirt || 0),
    repairing: !!c.repairing, inGarage: inGarage(c), splashAt: c.splashAt || 0,
  });
  const flat = isFlat();
  return {
    t, arena: currentArena(), map: mapMode,
    // Les étiquettes des bâtiments sont pour la vision de Muse uniquement :
    // elles ne partent pas dans l'état public affiché chez Lucas.
    // En terrain plat : aucun bâtiment, plot, circulation ni piéton.
    buildings: flat ? [] : BUILDINGS.map(({ label, ...b }) => b),
    cones: flat ? [] : CONES,
    cars: { lucas: fmt(cars.lucas), muse: fmt(cars.muse) },
    lucasConnected: t - lucasSeenAt < 4000,
    museLastCommandAt,
    weather: {
      condition: weather.condition,
      rain: +weather.rain.toFixed(2),
      grip: +gripFactor().toFixed(2),
      timeOfDay: +timeOfDay().toFixed(2),
    },
    garage: currentGarage(), fountain: flat ? null : FOUNTAIN,
    traffic: flat ? [] : traffic.map((c) => {
      const xy = trafficXY(c);
      return { id: c.id, x: +xy.x.toFixed(2), z: +xy.z.toFixed(2),
        heading: +trafficHeading(c).toFixed(3), speed: +c.speed.toFixed(2), color: c.color };
    }),
    pedestrians: flat ? [] : pedestrians.map((p) => ({
      id: p.id, x: +p.x.toFixed(2), z: +p.z.toFixed(2),
      heading: +p.heading.toFixed(3), phase: +p.phase.toFixed(2), color: p.color,
      filming: t < p.filmingUntil, bubble: t < p.bubbleUntil ? p.bubble : '',
    })),
    dog: flat ? null : { x: +dog.x.toFixed(2), z: +dog.z.toFixed(2), heading: +dog.heading.toFixed(3), phase: +dog.phase.toFixed(2) },
    instructions: instructions.map((i) => ({ id: i.id, text: i.text, t: i.t, status: i.status })),
  };
}

// ---------- HTTP ----------
function send(res, code, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(data);
}
function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 20000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { resolve({}); } });
  });
}
function museAuthorized(req) {
  if (!MUSE_KEY) return false;
  const given = req.headers['x-muse-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!given || given.length !== MUSE_KEY.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(MUSE_KEY));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (p === '/' || p === '/index.html') {
    return send(res, 200, fs.readFileSync(path.join(PUBLIC, 'index.html')), 'text/html');
  }
  if (p === '/manifest.webmanifest' || p === '/icon.svg') {
    const file = path.join(PUBLIC, p.slice(1));
    if (fs.existsSync(file)) {
      return send(res, 200, fs.readFileSync(file),
        p.endsWith('.svg') ? 'image/svg+xml' : 'application/manifest+json');
    }
  }

  // --- Joueur humain ---
  if (p === '/api/join' && req.method === 'POST') {
    const body = await readBody(req);
    const token = String(body.token || '');
    // Le dernier appareil qui rejoint prend le volant (évite qu'une vieille
    // session navigateur bloque le téléphone de Lucas en mode spectateur).
    lucasToken = token || crypto.randomBytes(12).toString('hex');
    lucasSeenAt = now();
    return send(res, 200, { role: 'lucas', token: lucasToken });
  }
  if (p === '/api/input' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    lucasSeenAt = now();
    cars.lucas.steer = clamp(+body.steer || 0, -1, 1);
    cars.lucas.throttle = clamp(+body.throttle || 0, -1, 1);
    if (body.horn) { cars.lucas.hornAt = now(); hornReaction(cars.lucas); }
    return send(res, 200, { ok: true });
  }
  if (p === '/api/say' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    lucasSeenAt = now();
    cars.lucas.bubble = String(body.text || '').slice(0, 120);
    cars.lucas.bubbleUntil = now() + 6000;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/instruct' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    const text = String(body.text || '').trim().slice(0, 120);
    if (!text) return send(res, 400, { error: 'instruction vide' });
    lucasSeenAt = now();
    const ins = { id: nextInstructionId++, text, t: now(), status: 'envoyee' };
    instructions.push(ins);
    while (instructions.length > 20) instructions.shift();
    cars.lucas.bubble = text; cars.lucas.bubbleUntil = now() + 6000;
    return send(res, 200, { ok: true, instruction: ins });
  }
  if (p === '/api/repair' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    lucasSeenAt = now();
    if (!inGarage(cars.lucas)) return send(res, 200, { ok: false, error: 'pas au garage' });
    cars.lucas.damage = 0; cars.lucas.dirt = 0;
    cars.lucas.bubble = 'Voiture comme neuve !'; cars.lucas.bubbleUntil = now() + 3500;
    return send(res, 200, { ok: true });
  }
  if (p === '/api/map' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    const next = body.map === 'plat' ? 'plat' : body.map === 'ville' ? 'ville' : null;
    if (!next) return send(res, 400, { error: "carte inconnue (ville ou plat)" });
    lucasSeenAt = now();
    if (next !== mapMode) setMap(next);
    return send(res, 200, { ok: true, map: mapMode, arena: currentArena(), state: publicState() });
  }
  if (p === '/api/public-state' && req.method === 'GET') {
    return send(res, 200, publicState());
  }

  // --- Muse (clé requise) ---
  if (p.startsWith('/api/muse-') || p === '/api/state') {
    if (!MUSE_KEY) return send(res, 503, { error: 'MUSE_DRIVE_KEY non configurée sur le serveur' });
    if (!museAuthorized(req)) return send(res, 401, { error: 'clé Muse manquante ou invalide' });
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, publicState());
    if (p === '/api/muse-view' && req.method === 'GET') return send(res, 200, museView());
    if (p === '/api/muse-drive' && req.method === 'POST') {
      const body = await readBody(req);
      // Commandes rétrocompatibles : steer/throttle directs. Nouvelles
      // consignes assistées : targetHeadingDeg et/ou targetSpeedKmh
      // (tenus par le serveur pendant la durée), ou stop:true.
      const hasHeading = body.targetHeadingDeg !== undefined && body.targetHeadingDeg !== null;
      const hasSpeed = body.targetSpeedKmh !== undefined && body.targetSpeedKmh !== null;
      const stop = body.stop === true;
      cars.muse.steer = clamp(+body.steer || 0, -1, 1);
      cars.muse.throttle = clamp(+body.throttle || 0, -1, 1);
      const duration = clamp(+body.durationMs || (stop ? 3000 : (hasHeading || hasSpeed) ? 1500 : 800), 50, 5000);
      museAssist = (hasHeading || hasSpeed || stop) ? {
        until: now() + duration,
        targetHeadingRad: hasHeading ? (+body.targetHeadingDeg) * Math.PI / 180 : null,
        targetSpeedKmh: hasSpeed ? clamp(+body.targetSpeedKmh, -16, 63) : null,
        stop,
      } : null;
      if (museAssist) applyMuseAssist();
      museCommandUntil = now() + duration;
      museLastCommandAt = now();
      if (body.horn) { cars.muse.hornAt = now(); hornReaction(cars.muse); }
      if (body.repair && inGarage(cars.muse)) { cars.muse.damage = 0; cars.muse.dirt = 0; }
      const mode = stop ? 'stop' : (hasHeading || hasSpeed) ? 'assiste' : 'direct';
      return send(res, 200, {
        ok: true, appliedMs: duration, mode,
        consigne: museAssist ? {
          targetHeadingDeg: hasHeading ? +body.targetHeadingDeg : null,
          targetSpeedKmh: museAssist.targetSpeedKmh, stop,
        } : null,
        resume: museView().resume,
        etat: museDriveSummary(),
        state: publicState(),
      });
    }
    if (p === '/api/muse-ack' && req.method === 'POST') {
      const body = await readBody(req);
      const ins = instructions.find((i) => i.id === +body.id);
      if (!ins) return send(res, 404, { error: 'instruction introuvable' });
      ins.status = body.done ? 'faite' : 'recue';
      const text = String(body.text || '').trim().slice(0, 120);
      if (text) { cars.muse.bubble = text; cars.muse.bubbleUntil = now() + 6000; }
      museLastCommandAt = now();
      return send(res, 200, { ok: true, instruction: ins });
    }
    if (p === '/api/muse-say' && req.method === 'POST') {
      const body = await readBody(req);
      cars.muse.bubble = String(body.text || '').slice(0, 120);
      cars.muse.bubbleUntil = now() + 6000;
      museLastCommandAt = now();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'endpoint Muse inconnu' });
  }

  return send(res, 404, { error: 'introuvable' });
});

server.listen(PORT, () => {
  console.log(`Conduite Lucas & Muse sur http://localhost:${PORT}` + (MUSE_KEY ? '' : ' (MUSE_DRIVE_KEY absente : endpoints Muse désactivés)'));
});
