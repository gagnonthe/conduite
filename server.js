// Conduite libre Lucas & Muse — serveur autoritaire, Node zéro dépendance.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const MUSE_KEY = process.env.MUSE_DRIVE_KEY || '';
const PUBLIC = path.join(__dirname, 'public');

// ---------- Monde ----------
const ARENA = 62; // demi-côté de l'arène (mètres)
// Bâtiments : boîtes alignées {x,z,w,d,h,couleur}
const BUILDINGS = [
  { x: -34, z: -34, w: 18, d: 14, h: 10, color: '#e8b04b' },
  { x: 34,  z: -36, w: 16, d: 16, h: 14, color: '#c9553e' },
  { x: -36, z: 32,  w: 20, d: 12, h: 8,  color: '#4b7f9e' },
  { x: 36,  z: 34,  w: 14, d: 18, h: 12, color: '#7a9e4b' },
  { x: 0,   z: -44, w: 22, d: 10, h: 9,  color: '#d97b4f' },
  { x: -46, z: -2,  w: 10, d: 20, h: 11, color: '#8e6bb5' },
  { x: 46,  z: 0,   w: 10, d: 22, h: 9,  color: '#4b9e8e' },
  { x: 2,   z: 46,  w: 24, d: 10, h: 13, color: '#c9a13e' },
  { x: -18, z: -16, w: 8,  d: 8,  h: 6,  color: '#b5546e' },
  { x: 20,  z: 18,  w: 8,  d: 8,  h: 7,  color: '#5e7fb5' },
];
// Plots : cercles {x,z}
const CONES = [];
for (let i = -2; i <= 2; i++) CONES.push({ x: i * 6, z: -24 });
for (let i = -2; i <= 2; i++) CONES.push({ x: -24, z: i * 6 + 14 });
for (let i = 0; i < 8; i++) {
  const a = (i / 8) * Math.PI * 2;
  CONES.push({ x: Math.cos(a) * 14, z: Math.sin(a) * 14 });
}

// ---------- Voitures ----------
function makeCar(name, x, z, heading) {
  return {
    name, x, z, heading, speed: 0, steer: 0, throttle: 0,
    // État dynamique interne (inertie moteur, braquage progressif).
    accel: 0, throttleSmooth: 0, steerAngle: 0,
    bubble: '', bubbleUntil: 0, hornAt: 0, lastInputAt: 0,
  };
}
const cars = {
  lucas: makeCar('Lucas', -12, 8, Math.PI / 2),
  muse: makeCar('Muse', 12, -8, -Math.PI / 2),
};

// Joueur humain : premier connecté = Lucas, reconnexion par jeton.
let lucasToken = null;
let lucasSeenAt = 0;
let museCommandUntil = 0;
let museLastCommandAt = 0;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const now = () => Date.now();

// ---------- Physique (arcade réaliste) ----------
// Modèle longitudinal : force moteur décroissante avec la vitesse, traînée
// aérodynamique quadratique, résistance au roulement, freinage progressif,
// marche arrière limitée. Direction : modèle bicyclette (empattement +
// angle de braquage), braquage max réduit à haute vitesse pour l'adhérence,
// commandes lissées (inertie moteur et volant) pour éviter les à-coups.
const MAX_SPEED = 21;          // ~76 km/h
const MAX_REVERSE = -5.5;      // ~20 km/h en marche arrière
const ENGINE_FORCE = 10.5;     // accélération max à basse vitesse (m/s²)
const BRAKE_FORCE = 8.5;       // décélération de freinage (m/s², ~0,9 g avec la traînée)
const WHEELBASE = 2.7;         // empattement (m)
function stepCar(car, dt) {
  // Lissage des commandes : le moteur et le volant ne répondent pas instantanément.
  const throttleRate = car.throttle > car.throttleSmooth ? 3.2 : 5.5;
  car.throttleSmooth += clamp(car.throttle - car.throttleSmooth, -throttleRate * dt, throttleRate * dt);
  const t = car.throttleSmooth;
  const v = car.speed;
  let a = 0;
  if (t > 0) {
    // Couple moteur : fort au départ, s'essouffle vers la vitesse max.
    const falloff = clamp(1 - Math.max(0, v) / (MAX_SPEED * 1.6), 0.12, 1);
    a += ENGINE_FORCE * t * falloff;
  } else if (t < 0) {
    if (v > 0.4) a += BRAKE_FORCE * t;                       // freinage
    else a += ENGINE_FORCE * 0.55 * t * clamp(1 - Math.abs(v) / 9, 0.25, 1); // marche arrière
  }
  // Traînée aéro (quadratique) + roulement (linéaire) + frein moteur au lever de pied.
  a -= 0.008 * v * Math.abs(v) + 0.08 * v;
  if (Math.abs(t) < 0.05 && Math.abs(v) > 0.4) a -= Math.sign(v) * 0.9;
  car.accel += (a - car.accel) * Math.min(1, dt * 8); // accélération lissée (affichage/transfert de masse)
  car.speed += a * dt;
  if (Math.abs(car.speed) < 0.05 && Math.abs(t) < 0.05) car.speed = 0;
  car.speed = clamp(car.speed, MAX_REVERSE, MAX_SPEED);

  // Direction : angle de braquage progressif, réduit avec la vitesse (adhérence).
  const maxSteer = 0.62 / (1 + Math.abs(car.speed) * 0.055); // ~35° à l'arrêt, ~14° à fond
  const targetAngle = car.steer * maxSteer;
  const steerRate = 4.2; // rad/s de rotation du volant ramené aux roues
  car.steerAngle += clamp(targetAngle - car.steerAngle, -steerRate * dt, steerRate * dt);
  if (Math.abs(car.speed) > 0.03) {
    // Modèle bicyclette : yaw = v / empattement * tan(angle), borné par l'adhérence latérale.
    let yawRate = (car.speed / WHEELBASE) * Math.tan(car.steerAngle);
    const maxYaw = 7.5 / Math.max(2.5, Math.abs(car.speed)); // ~0,75 g latéral max
    yawRate = clamp(yawRate, -maxYaw, maxYaw);
    car.heading += yawRate * dt;
  }
  car.x += Math.sin(car.heading) * car.speed * dt;
  car.z += Math.cos(car.heading) * car.speed * dt;
  collide(car);
}
function collide(car) {
  const r = 1.15;
  car.x = clamp(car.x, -ARENA + r, ARENA - r);
  car.z = clamp(car.z, -ARENA + r, ARENA - r);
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
      car.speed *= 0.35;
    }
  }
  for (const c of CONES) {
    const dx = car.x - c.x, dz = car.z - c.z, rr = r + 0.35, d2 = dx * dx + dz * dz;
    if (d2 < rr * rr && d2 > 1e-6) {
      const d = Math.sqrt(d2);
      car.x += (dx / d) * (rr - d); car.z += (dz / d) * (rr - d);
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
    const s = (a.speed + b.speed) / 2;
    a.speed = s * 0.6; b.speed = s * 0.6;
  }
}
setInterval(() => {
  const dt = 1 / 30;
  if (now() - lucasSeenAt > 4000) { cars.lucas.throttle = 0; cars.lucas.steer = 0; }
  if (now() > museCommandUntil) { cars.muse.throttle = 0; cars.muse.steer = 0; }
  stepCar(cars.lucas, dt);
  stepCar(cars.muse, dt);
  collideCars();
}, 1000 / 30);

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
  });
  return {
    t, arena: ARENA, buildings: BUILDINGS, cones: CONES,
    cars: { lucas: fmt(cars.lucas), muse: fmt(cars.muse) },
    lucasConnected: t - lucasSeenAt < 4000,
    museLastCommandAt,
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

  // --- Joueur humain ---
  if (p === '/api/join' && req.method === 'POST') {
    const body = await readBody(req);
    const token = String(body.token || '');
    if (!lucasToken || token === lucasToken || now() - lucasSeenAt > 8000) {
      lucasToken = token || crypto.randomBytes(12).toString('hex');
      lucasSeenAt = now();
      return send(res, 200, { role: 'lucas', token: lucasToken });
    }
    return send(res, 200, { role: 'spectateur', token: null });
  }
  if (p === '/api/input' && req.method === 'POST') {
    const body = await readBody(req);
    if (!lucasToken || body.token !== lucasToken) return send(res, 403, { error: 'pas le conducteur' });
    lucasSeenAt = now();
    cars.lucas.steer = clamp(+body.steer || 0, -1, 1);
    cars.lucas.throttle = clamp(+body.throttle || 0, -1, 1);
    if (body.horn) cars.lucas.hornAt = now();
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
  if (p === '/api/public-state' && req.method === 'GET') {
    return send(res, 200, publicState());
  }

  // --- Muse (clé requise) ---
  if (p.startsWith('/api/muse-') || p === '/api/state') {
    if (!MUSE_KEY) return send(res, 503, { error: 'MUSE_DRIVE_KEY non configurée sur le serveur' });
    if (!museAuthorized(req)) return send(res, 401, { error: 'clé Muse manquante ou invalide' });
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, publicState());
    if (p === '/api/muse-drive' && req.method === 'POST') {
      const body = await readBody(req);
      cars.muse.steer = clamp(+body.steer || 0, -1, 1);
      cars.muse.throttle = clamp(+body.throttle || 0, -1, 1);
      const duration = clamp(+body.durationMs || 800, 50, 5000);
      museCommandUntil = now() + duration;
      museLastCommandAt = now();
      if (body.horn) cars.muse.hornAt = now();
      return send(res, 200, { ok: true, appliedMs: duration, state: publicState() });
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
