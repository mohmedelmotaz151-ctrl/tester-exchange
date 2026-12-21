import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

// تبادل المختبِرين — API واحد لكل العمليات، وقاعدة بيانات Postgres (Neon) دائمة.
// يشمل: نقاط التبادل، شراء نقاط بطلب يدوي بانتظار اعتماد الإدارة، تطبيقات مدفوعة
// «اكسب المال»، محفظة أرباح بالهللة، وطلبات سحب تُعالج يدويًا بعد اعتماد الإدارة.
const DB_URL =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING;

// باقات شراء النقاط: النقاط -> السعر بالهللة (19/49/129 ريالًا).
const POINT_PACKAGES = [
  { points: 100, priceHalalas: 1900 },
  { points: 300, priceHalalas: 4900 },
  { points: 1000, priceHalalas: 12900 },
];
const MIN_REWARD_HALALAS = 500; // 5 ريالات كحد أدنى لمكافأة المختبِر الواحد
const MAX_REWARD_HALALAS = 100000; // 1000 ريال كحد أقصى لمكافأة المختبِر الواحد
const MIN_WITHDRAWAL_HALALAS = 5000; // 50 ريالًا كحد أدنى للسحب
const WITHDRAW_METHODS = ['paypal', 'bank', 'wallet'];

// حسابات الإدارة التي تعتمد طلبات شراء النقاط والسحب.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'mohmedelmotaz151@gmail.com')
  .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
const isAdmin = (user) => Boolean(user && ADMIN_EMAILS.includes(String(user.email || '').toLowerCase()));

// بوابة دفع مستقبلية (Moyasar/Tap): وجود المفاتيح لا يفعّل دفعًا تلقائيًا بعد؛
// تبقى الطلبات يدوية بانتظار اعتماد الإدارة حتى يُبنى تكامل البوابة فعليًا.
const GATEWAY_KEYS_PRESENT = Boolean(process.env.MOYASAR_SECRET_KEY && process.env.MOYASAR_PUBLISHABLE_KEY);

let sqlClient = null;
let ready = null;

function db() {
  if (!DB_URL) throw new HttpError(503, 'قاعدة البيانات غير مهيأة بعد. اربط Neon Postgres بالمشروع على Vercel ثم أعد النشر.');
  if (!sqlClient) sqlClient = neon(DB_URL);
  return sqlClient;
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function init() {
  if (!ready) {
    ready = (async () => {
      const q = db();
      await q`CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        pass TEXT NOT NULL,
        points INTEGER NOT NULL DEFAULT 50 CHECK (points >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
      await q`ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_halalas INTEGER NOT NULL DEFAULT 0 CHECK (wallet_halalas >= 0)`;
      await q`CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL
      )`;
      await q`CREATE TABLE IF NOT EXISTS apps (
        id SERIAL PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        test_url TEXT NOT NULL,
        seats INTEGER NOT NULL CHECK (seats BETWEEN 1 AND 100),
        status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
      await q`ALTER TABLE apps ADD COLUMN IF NOT EXISTS is_paid BOOLEAN NOT NULL DEFAULT FALSE`;
      await q`ALTER TABLE apps ADD COLUMN IF NOT EXISTS reward_halalas INTEGER NOT NULL DEFAULT 0 CHECK (reward_halalas >= 0)`;
      await q`CREATE TABLE IF NOT EXISTS joins (
        id SERIAL PRIMARY KEY,
        app_id INTEGER NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
        tester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (app_id, tester_id)
      )`;
      await q`CREATE TABLE IF NOT EXISTS ledger (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
      await q`CREATE TABLE IF NOT EXISTS checkins (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day DATE NOT NULL,
        PRIMARY KEY (user_id, day)
      )`;
      await q`CREATE TABLE IF NOT EXISTS point_orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        package_points INTEGER NOT NULL CHECK (package_points > 0),
        price_halalas INTEGER NOT NULL CHECK (price_halalas > 0),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      )`;
      await q`CREATE TABLE IF NOT EXISTS wallet_ledger (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount_halalas INTEGER NOT NULL,
        reason TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`;
      await q`CREATE TABLE IF NOT EXISTS wallet_orders (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount_halalas INTEGER NOT NULL CHECK (amount_halalas > 0),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      )`;
      await q`CREATE TABLE IF NOT EXISTS withdrawals (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount_halalas INTEGER NOT NULL CHECK (amount_halalas > 0),
        method TEXT NOT NULL CHECK (method IN ('paypal','bank','wallet')),
        payout_details TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        decided_at TIMESTAMPTZ
      )`;
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(obj));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) return JSON.parse(req.body);
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 100000) throw new HttpError(413, 'الطلب كبير جدًا'); }
  return raw ? JSON.parse(raw) : {};
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return salt + ':' + hash;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function cookieToken(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === 'te_session') return decodeURIComponent(rest.join('='));
  }
  return null;
}

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const q = db();
  await q`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (${sha256(token)}, ${userId}, now() + interval '30 days')`;
  res.setHeader('Set-Cookie', 'te_session=' + token + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000');
}

async function currentUser(req) {
  const token = cookieToken(req);
  if (!token) return null;
  const q = db();
  const rows = await q`SELECT u.id, u.name, u.email, u.points, u.wallet_halalas FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now()`;
  return rows[0] || null;
}

function requireUser(user) {
  if (!user) throw new HttpError(401, 'سجّل الدخول أولًا');
  return user;
}

function requireAdmin(user) {
  requireUser(user);
  if (!isAdmin(user)) throw new HttpError(403, 'هذه العملية للإدارة فقط');
  return user;
}

function riyadhToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const sar = (halalas) => (Number(halalas || 0) / 100).toFixed(2).replace(/\.00$/, '');

async function state(user) {
  const q = db();
  const uid = user ? user.id : 0;
  const today = riyadhToday();
  const admin = isAdmin(user);
  const [market, leaderboard, myApps, testers, myJoins, ledger, checkinRows, myOrders, myWithdrawals, walletLedger, adminOrders, adminWithdrawals, myWalletOrders, adminWalletOrders] = await Promise.all([
    q`SELECT a.id, a.title, a.description, a.test_url, a.seats, a.status, a.created_at, a.owner_id,
        a.is_paid, a.reward_halalas,
        u.name AS owner_name,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status IN ('pending','confirmed')) AS occupied,
        (SELECT j.status FROM joins j WHERE j.app_id = a.id AND j.tester_id = ${uid}) AS my_status
      FROM apps a JOIN users u ON u.id = a.owner_id
      WHERE a.status = 'open' ORDER BY a.is_paid DESC, a.created_at DESC LIMIT 200`,
    q`SELECT u.name, u.points,
        count(j.id) FILTER (WHERE j.status = 'confirmed')::int AS confirmed_tests
      FROM users u LEFT JOIN joins j ON j.tester_id = u.id
      GROUP BY u.id, u.name, u.points
      ORDER BY confirmed_tests DESC, u.points DESC, u.created_at ASC LIMIT 20`,
    user ? q`SELECT a.id, a.title, a.description, a.test_url, a.seats, a.status, a.created_at, a.is_paid, a.reward_halalas,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status IN ('pending','confirmed')) AS occupied,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status = 'confirmed') AS confirmed
      FROM apps a WHERE a.owner_id = ${uid} ORDER BY a.created_at DESC` : Promise.resolve([]),
    user ? q`SELECT j.id, j.app_id, j.status, j.created_at, u.name AS tester_name, u.email AS tester_email
      FROM joins j JOIN apps a ON a.id = j.app_id JOIN users u ON u.id = j.tester_id
      WHERE a.owner_id = ${uid} ORDER BY j.created_at ASC` : Promise.resolve([]),
    user ? q`SELECT j.id, j.status, j.created_at, a.title, a.test_url, a.status AS app_status, a.is_paid, a.reward_halalas, u.name AS owner_name
      FROM joins j JOIN apps a ON a.id = j.app_id JOIN users u ON u.id = a.owner_id
      WHERE j.tester_id = ${uid} ORDER BY j.created_at DESC` : Promise.resolve([]),
    user ? q`SELECT amount, reason, created_at FROM ledger WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 100` : Promise.resolve([]),
    user ? q`SELECT count(*)::int AS total, bool_or(day = ${today}::date) AS today FROM checkins WHERE user_id = ${uid}` : Promise.resolve([{ total: 0, today: false }]),
    user ? q`SELECT id, package_points, price_halalas, status, created_at FROM point_orders WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 50` : Promise.resolve([]),
    user ? q`SELECT id, amount_halalas, method, status, created_at FROM withdrawals WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 50` : Promise.resolve([]),
    user ? q`SELECT amount_halalas, reason, created_at FROM wallet_ledger WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 100` : Promise.resolve([]),
    admin ? q`SELECT o.id, o.package_points, o.price_halalas, o.status, o.created_at, u.name AS user_name, u.email AS user_email
      FROM point_orders o JOIN users u ON u.id = o.user_id
      WHERE o.status = 'pending' ORDER BY o.created_at ASC LIMIT 100` : Promise.resolve([]),
    admin ? q`SELECT w.id, w.amount_halalas, w.method, w.payout_details, w.status, w.created_at, u.name AS user_name, u.email AS user_email
      FROM withdrawals w JOIN users u ON u.id = w.user_id
      WHERE w.status = 'pending' ORDER BY w.created_at ASC LIMIT 100` : Promise.resolve([]),
    user ? q`SELECT id, amount_halalas, status, created_at FROM wallet_orders WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 50` : Promise.resolve([]),
    admin ? q`SELECT o.id, o.amount_halalas, o.status, o.created_at, u.name AS user_name, u.email AS user_email
      FROM wallet_orders o JOIN users u ON u.id = o.user_id
      WHERE o.status = 'pending' ORDER BY o.created_at ASC LIMIT 100` : Promise.resolve([]),
  ]);
  const appsWithTesters = myApps.map((a) => ({ ...a, testers: testers.filter((t) => t.app_id === a.id) }));
  return {
    user: user ? { ...user, is_admin: admin } : null,
    market,
    leaderboard,
    myApps: appsWithTesters,
    myJoins,
    ledger,
    daily: { total: checkinRows[0]?.total || 0, today: Boolean(checkinRows[0]?.today), max: 14 },
    packages: POINT_PACKAGES,
    minRewardHalalas: MIN_REWARD_HALALAS,
    minWithdrawalHalalas: MIN_WITHDRAWAL_HALALAS,
    gatewayKeysPresent: GATEWAY_KEYS_PRESENT,
    myOrders,
    myWithdrawals,
    walletLedger,
    adminOrders,
    adminWithdrawals,
    myWalletOrders,
    adminWalletOrders,
  };
}

export default async function handler(req, res) {
  try {
    if (req.method !== 'POST') return send(res, 405, { error: 'الطريقة غير مدعومة' });
    await init();
    const q = db();
    const body = await readBody(req);
    const action = clean(body.action, 40);

    if (action === 'state') {
      return send(res, 200, await state(await currentUser(req)));
    }

    if (action === 'register') {
      const name = clean(body.name, 80);
      const email = clean(body.email, 200).toLowerCase();
      const password = String(body.password || '');
      if (name.length < 2) throw new HttpError(400, 'أدخل اسمًا صحيحًا');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'أدخل بريدًا إلكترونيًا صحيحًا');
      if (password.length < 8) throw new HttpError(400, 'كلمة المرور يجب أن تكون 8 أحرف على الأقل');
      let rows;
      try {
        rows = await q`INSERT INTO users (name, email, pass, points) VALUES (${name}, ${email}, ${hashPassword(password)}, 50) RETURNING id, name, email, points, wallet_halalas`;
      } catch (e) {
        if (e && e.code === '23505') throw new HttpError(409, 'هذا البريد مسجل مسبقًا، سجّل الدخول');
        throw e;
      }
      await q`INSERT INTO ledger (user_id, amount, reason) VALUES (${rows[0].id}, 50, 'نقاط ترحيبية عند التسجيل')`;
      await startSession(res, rows[0].id);
      return send(res, 200, { message: 'أهلًا بك! حصلت على 50 نقطة ترحيبية', ...(await state(rows[0])) });
    }

    if (action === 'login') {
      const email = clean(body.email, 200).toLowerCase();
      const password = String(body.password || '');
      const rows = await q`SELECT id, name, email, points, wallet_halalas, pass FROM users WHERE email = ${email}`;
      const found = rows[0];
      if (!found || !verifyPassword(password, found.pass)) throw new HttpError(401, 'البريد أو كلمة المرور غير صحيحة');
      const user = { id: found.id, name: found.name, email: found.email, points: found.points, wallet_halalas: found.wallet_halalas };
      await startSession(res, user.id);
      return send(res, 200, { message: 'تم تسجيل الدخول', ...(await state(user)) });
    }

    if (action === 'logout') {
      const token = cookieToken(req);
      if (token) await q`DELETE FROM sessions WHERE token_hash = ${sha256(token)}`;
      res.setHeader('Set-Cookie', 'te_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
      return send(res, 200, { message: 'تم تسجيل الخروج', ...(await state(null)) });
    }

    const user = requireUser(await currentUser(req));

    if (action === 'checkin') {
      const today = riyadhToday();
      const rows = await q`WITH c AS (
          INSERT INTO checkins (user_id, day)
          SELECT ${user.id}, ${today}::date
          WHERE (SELECT count(*) FROM checkins WHERE user_id = ${user.id}) < 14
          ON CONFLICT (user_id, day) DO NOTHING
          RETURNING user_id
        ), u AS (
          UPDATE users SET points = points + 1 WHERE id IN (SELECT user_id FROM c) RETURNING id
        ), l AS (
          INSERT INTO ledger (user_id, amount, reason) SELECT user_id, 1, 'نقطة حضور يومي' FROM c RETURNING id
        )
        SELECT count(*)::int AS added FROM c`;
      if (!rows[0] || rows[0].added === 0) {
        const info = await q`SELECT count(*)::int AS total FROM checkins WHERE user_id = ${user.id}`;
        throw new HttpError(400, info[0].total >= 14 ? 'أكملت 14 يوم حضور، انتهت نقاط الحضور اليومي' : 'سجلت حضورك اليوم مسبقًا، عد غدًا');
      }
      return send(res, 200, { message: 'أحسنت! أضيفت نقطة حضور يومي', ...(await state(await currentUser(req))) });
    }

    if (action === 'buyPoints') {
      const pkg = POINT_PACKAGES.find((p) => p.points === Number(body.packagePoints));
      if (!pkg) throw new HttpError(400, 'اختر باقة نقاط صحيحة');
      await q`INSERT INTO point_orders (user_id, package_points, price_halalas) VALUES (${user.id}, ${pkg.points}, ${pkg.priceHalalas})`;
      return send(res, 200, {
        message: 'أُنشئ طلب شراء ' + pkg.points + ' نقطة مقابل ' + sar(pkg.priceHalalas) + ' ريال. هذا ليس دفعًا مكتملًا: ادفع المبلغ للإدارة بالطريقة المتفق عليها، وستُضاف النقاط بعد تأكيد الإدارة استلام الدفع.',
        ...(await state(await currentUser(req))),
      });
    }

    if (action === 'topupWallet') {
      const amountHalalas = Math.round(Number(body.amountSar) * 100);
      if (!Number.isInteger(amountHalalas) || amountHalalas < 2500 || amountHalalas > 1000000) {
        throw new HttpError(400, 'مبلغ شحن المحفظة بين 25 و10000 ريال');
      }
      await q`INSERT INTO wallet_orders (user_id, amount_halalas) VALUES (${user.id}, ${amountHalalas})`;
      return send(res, 200, {
        message: 'أُنشئ طلب شحن محفظة بمبلغ ' + sar(amountHalalas) + ' ريال. هذا ليس دفعًا مكتملًا: ادفع المبلغ للإدارة بالطريقة المتفق عليها، وسيُضاف الرصيد بعد تأكيد الإدارة استلام الدفع.',
        ...(await state(await currentUser(req))),
      });
    }

    if (action === 'publish') {
      const title = clean(body.title, 120);
      const description = clean(body.description, 1000);
      const testUrl = clean(body.testUrl, 500);
      const seats = Number(body.seats);
      const isPaid = body.isPaid === true || body.isPaid === 'true';
      if (title.length < 2) throw new HttpError(400, 'أدخل اسم التطبيق');
      if (!Number.isInteger(seats) || seats < 1 || seats > 100) throw new HttpError(400, 'عدد المختبِرين بين 1 و100');
      let parsed;
      try { parsed = new URL(testUrl); } catch { throw new HttpError(400, 'أدخل رابط اختبار صحيحًا يبدأ بـ https://'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new HttpError(400, 'رابط الاختبار يجب أن يبدأ بـ http أو https');
      let rewardHalalas = 0;
      if (isPaid) {
        rewardHalalas = Math.round(Number(body.rewardSar) * 100);
        if (!Number.isInteger(rewardHalalas) || rewardHalalas < MIN_REWARD_HALALAS || rewardHalalas > MAX_REWARD_HALALAS) {
          throw new HttpError(400, 'مكافأة المختبِر الواحد بين ' + sar(MIN_REWARD_HALALAS) + ' و' + sar(MAX_REWARD_HALALAS) + ' ريال');
        }
      }
      const cost = seats * 10;
      const totalReward = seats * rewardHalalas;
      const fresh = await q`SELECT points, wallet_halalas FROM users WHERE id = ${user.id}`;
      if (fresh[0].points < cost) throw new HttpError(400, 'نقاطك لا تكفي: تحتاج ' + cost + ' نقطة لنشر هذا التطبيق');
      if (isPaid && fresh[0].wallet_halalas < totalReward) {
        throw new HttpError(400, 'رصيد محفظتك لا يكفي لحجز المكافآت: تحتاج ' + sar(totalReward) + ' ريال ورصيدك ' + sar(fresh[0].wallet_halalas) + ' ريال');
      }
      const rows = await q`WITH u AS (
          UPDATE users SET points = points - ${cost}, wallet_halalas = wallet_halalas - ${totalReward}
          WHERE id = ${user.id} AND points >= ${cost} AND wallet_halalas >= ${totalReward} RETURNING id
        ), l AS (
          INSERT INTO ledger (user_id, amount, reason) SELECT id, ${-cost}, ${'نشر تطبيق: ' + title + ' (' + seats + ' مختبِر × 10 نقاط)'} FROM u RETURNING id
        ), wl AS (
          INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
          SELECT id, ${-totalReward}, ${'حجز مكافآت تطبيق مدفوع: ' + title + ' (' + seats + ' مختبِر × ' + sar(rewardHalalas) + ' ريال)'} FROM u WHERE ${totalReward} > 0 RETURNING id
        )
        INSERT INTO apps (owner_id, title, description, test_url, seats, is_paid, reward_halalas)
        SELECT id, ${title}, ${description}, ${testUrl}, ${seats}, ${isPaid}, ${rewardHalalas} FROM u RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'نقاطك أو رصيد محفظتك لا يكفي لنشر هذا التطبيق');
      return send(res, 200, {
        message: isPaid
          ? 'نُشر تطبيقك المدفوع في قسم اكسب المال، وخُصم ' + cost + ' نقطة وحُجز ' + sar(totalReward) + ' ريال مكافآت من محفظتك'
          : 'نُشر تطبيقك في السوق وخصم ' + cost + ' نقطة',
        ...(await state(await currentUser(req))),
      });
    }

    if (action === 'join') {
      const appId = Number(body.appId);
      if (!Number.isInteger(appId)) throw new HttpError(400, 'تطبيق غير صحيح');
      const found = await q`SELECT owner_id, status, is_paid, reward_halalas FROM apps WHERE id = ${appId}`;
      if (!found[0]) throw new HttpError(404, 'التطبيق غير موجود');
      if (found[0].owner_id === user.id) throw new HttpError(400, 'لا يمكنك اختبار تطبيقك بنفسك');
      if (found[0].status !== 'open') throw new HttpError(400, 'هذا التطبيق مغلق');
      const rows = await q`INSERT INTO joins (app_id, tester_id)
        SELECT ${appId}, ${user.id}
        WHERE EXISTS (SELECT 1 FROM apps WHERE id = ${appId} AND status = 'open' AND owner_id <> ${user.id})
          AND (SELECT count(*) FROM joins WHERE app_id = ${appId} AND status IN ('pending','confirmed'))
              < (SELECT seats FROM apps WHERE id = ${appId})
        ON CONFLICT (app_id, tester_id) DO UPDATE SET status = 'pending', created_at = now()
          WHERE joins.status = 'rejected'
        RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'إما أنك منضم مسبقًا أو اكتملت مقاعد هذا التطبيق');
      return send(res, 200, {
        message: found[0].is_paid
          ? 'انضممت للاختبار المدفوع. افتح رابط الاختبار وجرّب التطبيق، وستكسب 10 نقاط و' + sar(found[0].reward_halalas) + ' ريال في محفظتك عند تأكيد صاحبه'
          : 'انضممت للاختبار. افتح رابط الاختبار وجرّب التطبيق، وستكسب 10 نقاط عند تأكيد صاحبه',
        ...(await state(await currentUser(req))),
      });
    }

    if (action === 'decide') {
      const joinId = Number(body.joinId);
      const decision = clean(body.decision, 20);
      if (!Number.isInteger(joinId) || !['confirm', 'reject'].includes(decision)) throw new HttpError(400, 'قرار غير صحيح');
      if (decision === 'confirm') {
        const rows = await q`WITH j AS (
            UPDATE joins SET status = 'confirmed'
            WHERE id = ${joinId} AND status = 'pending'
              AND EXISTS (SELECT 1 FROM apps WHERE id = joins.app_id AND owner_id = ${user.id})
            RETURNING tester_id, app_id
          ), a AS (
            SELECT ap.is_paid, ap.reward_halalas, ap.title FROM apps ap JOIN j ON j.app_id = ap.id
          ), u AS (
            -- تحديث واحد للنقاط والمحفظة معًا: تحديثان منفصلان على نفس الصف داخل CTE يتصارعان وتضيع إحدى القيمتين
            UPDATE users SET points = points + 10,
              wallet_halalas = wallet_halalas + CASE WHEN (SELECT is_paid FROM a) THEN (SELECT reward_halalas FROM a) ELSE 0 END
            WHERE id IN (SELECT tester_id FROM j) RETURNING id
          ), l AS (
            INSERT INTO ledger (user_id, amount, reason) SELECT tester_id, 10, 'مكافأة تأكيد اختبار تطبيق' FROM j RETURNING id
          ), wl AS (
            INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
            SELECT j.tester_id, a.reward_halalas, 'مكافأة اختبار مدفوع: ' || a.title FROM j, a
            WHERE a.is_paid AND a.reward_halalas > 0 RETURNING id
          )
          SELECT count(*)::int AS done,
            COALESCE((SELECT is_paid FROM a), FALSE) AS is_paid,
            COALESCE((SELECT reward_halalas FROM a), 0)::int AS reward_halalas
          FROM j`;
        if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن تأكيد هذا الطلب (ربما عولج مسبقًا)');
        return send(res, 200, {
          message: rows[0].is_paid
            ? 'تم التأكيد، وحصل المختبِر على 10 نقاط و' + sar(rows[0].reward_halalas) + ' ريال في محفظته'
            : 'تم التأكيد، وحصل المختبِر على 10 نقاط',
          ...(await state(await currentUser(req))),
        });
      }
      const rows = await q`UPDATE joins SET status = 'rejected'
        WHERE id = ${joinId} AND status = 'pending'
          AND EXISTS (SELECT 1 FROM apps WHERE id = joins.app_id AND owner_id = ${user.id})
        RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'لا يمكن رفض هذا الطلب (ربما عولج مسبقًا)');
      return send(res, 200, { message: 'رُفض الطلب وتحرر المقعد لمختبِر آخر', ...(await state(await currentUser(req))) });
    }

    if (action === 'close') {
      const appId = Number(body.appId);
      if (!Number.isInteger(appId)) throw new HttpError(400, 'تطبيق غير صحيح');
      const rows = await q`WITH a AS (
          UPDATE apps SET status = 'closed' WHERE id = ${appId} AND owner_id = ${user.id} AND status = 'open'
          RETURNING id, seats, is_paid, reward_halalas, title
        ), occ AS (
          SELECT count(*)::int AS c FROM joins WHERE app_id IN (SELECT id FROM a) AND status IN ('pending','confirmed')
        ), refund AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM a)
              THEN GREATEST((SELECT seats FROM a) - (SELECT c FROM occ), 0) * 10 ELSE 0 END AS points_amt,
            CASE WHEN EXISTS (SELECT 1 FROM a WHERE is_paid)
              THEN GREATEST((SELECT seats FROM a) - (SELECT c FROM occ), 0) * (SELECT reward_halalas FROM a) ELSE 0 END AS wallet_amt
        ), u AS (
          UPDATE users SET points = points + (SELECT points_amt FROM refund),
            wallet_halalas = wallet_halalas + (SELECT wallet_amt FROM refund)
          WHERE id = ${user.id} AND ((SELECT points_amt FROM refund) > 0 OR (SELECT wallet_amt FROM refund) > 0) RETURNING id
        ), l AS (
          INSERT INTO ledger (user_id, amount, reason)
          SELECT ${user.id}, points_amt, 'استرداد نقاط المقاعد الفارغة عند إغلاق تطبيق' FROM refund WHERE points_amt > 0 RETURNING id
        ), wl AS (
          INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
          SELECT ${user.id}, wallet_amt, 'استرداد مكافآت المقاعد الفارغة عند إغلاق تطبيق مدفوع' FROM refund WHERE wallet_amt > 0 RETURNING id
        )
        SELECT EXISTS (SELECT 1 FROM a) AS ok, (SELECT points_amt FROM refund) AS refund, (SELECT wallet_amt FROM refund) AS wallet_refund`;
      if (!rows[0] || !rows[0].ok) throw new HttpError(400, 'لا يمكن إغلاق هذا التطبيق (ربما أُغلق مسبقًا)');
      const refund = Number(rows[0].refund || 0);
      const walletRefund = Number(rows[0].wallet_refund || 0);
      let message;
      if (refund > 0 || walletRefund > 0) {
        message = 'أُغلق التطبيق واسترددت ' + refund + ' نقطة'
          + (walletRefund > 0 ? ' و' + sar(walletRefund) + ' ريال من مكافآت المقاعد الفارغة' : ' عن المقاعد الفارغة')
          + '. الطلبات المعلقة ما زالت قابلة للتأكيد أو الرفض.';
      } else {
        message = 'أُغلق التطبيق، ولا مقاعد فارغة للاسترداد. الطلبات المعلقة ما زالت قابلة للتأكيد أو الرفض.';
      }
      return send(res, 200, { message, ...(await state(await currentUser(req))) });
    }

    if (action === 'withdraw') {
      const amountHalalas = Math.round(Number(body.amountSar) * 100);
      const method = clean(body.method, 20);
      const details = clean(body.details, 500);
      if (!Number.isInteger(amountHalalas) || amountHalalas < MIN_WITHDRAWAL_HALALAS) {
        throw new HttpError(400, 'الحد الأدنى للسحب ' + sar(MIN_WITHDRAWAL_HALALAS) + ' ريال');
      }
      if (!WITHDRAW_METHODS.includes(method)) throw new HttpError(400, 'اختر وسيلة استلام صحيحة');
      if (details.length < 3) throw new HttpError(400, 'أدخل بيانات الاستلام (بريد PayPal أو الآيبان أو رقم المحفظة)');
      const rows = await q`WITH u AS (
          UPDATE users SET wallet_halalas = wallet_halalas - ${amountHalalas}
          WHERE id = ${user.id} AND wallet_halalas >= ${amountHalalas} RETURNING id
        ), wl AS (
          INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
          SELECT id, ${-amountHalalas}, 'حجز مبلغ طلب سحب بانتظار اعتماد الإدارة' FROM u RETURNING id
        )
        INSERT INTO withdrawals (user_id, amount_halalas, method, payout_details)
        SELECT id, ${amountHalalas}, ${method}, ${details} FROM u RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'رصيد محفظتك لا يكفي لهذا السحب');
      return send(res, 200, {
        message: 'أُنشئ طلب سحب ' + sar(amountHalalas) + ' ريال وحُجز المبلغ من محفظتك. ستعالجه الإدارة يدويًا بعد المراجعة، ولا يوجد دفع فوري.',
        ...(await state(await currentUser(req))),
      });
    }

    if (action === 'adminDecideOrder') {
      requireAdmin(user);
      const orderId = Number(body.orderId);
      const decision = clean(body.decision, 20);
      if (!Number.isInteger(orderId) || !['approve', 'reject'].includes(decision)) throw new HttpError(400, 'قرار غير صحيح');
      if (decision === 'approve') {
        const rows = await q`WITH o AS (
            UPDATE point_orders SET status = 'approved', decided_at = now()
            WHERE id = ${orderId} AND status = 'pending'
            RETURNING user_id, package_points, price_halalas
          ), u AS (
            UPDATE users SET points = points + (SELECT package_points FROM o)
            WHERE id IN (SELECT user_id FROM o) RETURNING id
          ), l AS (
            INSERT INTO ledger (user_id, amount, reason)
            SELECT user_id, package_points, 'شراء نقاط: ' || package_points || ' نقطة مقابل ' || (price_halalas / 100.0) || ' ريال (اعتماد الإدارة بعد استلام الدفع)' FROM o
            RETURNING id
          )
          SELECT count(*)::int AS done FROM o`;
        if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن اعتماد هذا الطلب (ربما عولج مسبقًا)');
        return send(res, 200, { message: 'اعتُمد طلب شراء النقاط وأُضيفت النقاط للمستخدم', ...(await state(await currentUser(req))) });
      }
      const rows = await q`UPDATE point_orders SET status = 'rejected', decided_at = now()
        WHERE id = ${orderId} AND status = 'pending' RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'لا يمكن رفض هذا الطلب (ربما عولج مسبقًا)');
      return send(res, 200, { message: 'رُفض طلب شراء النقاط', ...(await state(await currentUser(req))) });
    }

    if (action === 'adminDecideWalletOrder') {
      requireAdmin(user);
      const orderId = Number(body.orderId);
      const decision = clean(body.decision, 20);
      if (!Number.isInteger(orderId) || !['approve', 'reject'].includes(decision)) throw new HttpError(400, 'قرار غير صحيح');
      if (decision === 'approve') {
        const rows = await q`WITH o AS (
            UPDATE wallet_orders SET status = 'approved', decided_at = now()
            WHERE id = ${orderId} AND status = 'pending'
            RETURNING user_id, amount_halalas
          ), u AS (
            UPDATE users SET wallet_halalas = wallet_halalas + (SELECT amount_halalas FROM o)
            WHERE id IN (SELECT user_id FROM o) RETURNING id
          ), wl AS (
            INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
            SELECT user_id, amount_halalas, 'شحن محفظة باعتماد الإدارة بعد استلام الدفع' FROM o RETURNING id
          )
          SELECT count(*)::int AS done FROM o`;
        if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن اعتماد طلب الشحن هذا (ربما عولج مسبقًا)');
        return send(res, 200, { message: 'اعتُمد طلب شحن المحفظة وأُضيف الرصيد للمستخدم', ...(await state(await currentUser(req))) });
      }
      const rows = await q`UPDATE wallet_orders SET status = 'rejected', decided_at = now()
        WHERE id = ${orderId} AND status = 'pending' RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'لا يمكن رفض طلب الشحن هذا (ربما عولج مسبقًا)');
      return send(res, 200, { message: 'رُفض طلب شحن المحفظة', ...(await state(await currentUser(req))) });
    }

    if (action === 'adminDecideWithdrawal') {
      requireAdmin(user);
      const withdrawalId = Number(body.withdrawalId);
      const decision = clean(body.decision, 20);
      if (!Number.isInteger(withdrawalId) || !['approve', 'reject'].includes(decision)) throw new HttpError(400, 'قرار غير صحيح');
      if (decision === 'approve') {
        // الاعتماد يعني أن الإدارة حوّلت المبلغ يدويًا خارج النظام؛ المبلغ محجوز أصلًا منذ إنشاء الطلب.
        const rows = await q`WITH w AS (
            UPDATE withdrawals SET status = 'approved', decided_at = now()
            WHERE id = ${withdrawalId} AND status = 'pending'
            RETURNING user_id, amount_halalas
          ), wl AS (
            INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
            SELECT user_id, 0, 'اعتماد طلب سحب وتحويله يدويًا خارج النظام' FROM w RETURNING id
          )
          SELECT count(*)::int AS done FROM w`;
        if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن اعتماد طلب السحب هذا (ربما عولج مسبقًا)');
        return send(res, 200, { message: 'اعتُمد طلب السحب. تأكد أنك حوّلت المبلغ للمستخدم يدويًا خارج النظام.', ...(await state(await currentUser(req))) });
      }
      const rows = await q`WITH w AS (
          UPDATE withdrawals SET status = 'rejected', decided_at = now()
          WHERE id = ${withdrawalId} AND status = 'pending'
          RETURNING user_id, amount_halalas
        ), u AS (
          UPDATE users SET wallet_halalas = wallet_halalas + (SELECT amount_halalas FROM w)
          WHERE id IN (SELECT user_id FROM w) RETURNING id
        ), wl AS (
          INSERT INTO wallet_ledger (user_id, amount_halalas, reason)
          SELECT user_id, amount_halalas, 'إعادة مبلغ طلب سحب مرفوض إلى المحفظة' FROM w RETURNING id
        )
        SELECT count(*)::int AS done FROM w`;
      if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن رفض طلب السحب هذا (ربما عولج مسبقًا)');
      return send(res, 200, { message: 'رُفض طلب السحب وأُعيد المبلغ لمحفظة المستخدم', ...(await state(await currentUser(req))) });
    }

    throw new HttpError(400, 'عملية غير معروفة');
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return send(res, status, { error: status === 500 ? 'حدث خطأ في الخادم، حاول مرة أخرى' : e.message });
  }
}
