import { neon } from '@neondatabase/serverless';
import crypto from 'node:crypto';

// تبادل المختبِرين — API واحد لكل العمليات، وقاعدة بيانات Postgres (Neon) دائمة.
const DB_URL =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.DATABASE_URL_UNPOOLED ||
  process.env.POSTGRES_URL_NON_POOLING;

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
  const rows = await q`SELECT u.id, u.name, u.email, u.points FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ${sha256(token)} AND s.expires_at > now()`;
  return rows[0] || null;
}

function requireUser(user) {
  if (!user) throw new HttpError(401, 'سجّل الدخول أولًا');
  return user;
}

function riyadhToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

async function state(user) {
  const q = db();
  const uid = user ? user.id : 0;
  const today = riyadhToday();
  const [market, leaderboard, myApps, testers, myJoins, ledger, checkinRows] = await Promise.all([
    q`SELECT a.id, a.title, a.description, a.test_url, a.seats, a.status, a.created_at, a.owner_id,
        u.name AS owner_name,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status IN ('pending','confirmed')) AS occupied,
        (SELECT j.status FROM joins j WHERE j.app_id = a.id AND j.tester_id = ${uid}) AS my_status
      FROM apps a JOIN users u ON u.id = a.owner_id
      WHERE a.status = 'open' ORDER BY a.created_at DESC LIMIT 200`,
    q`SELECT u.name, u.points,
        count(j.id) FILTER (WHERE j.status = 'confirmed')::int AS confirmed_tests
      FROM users u LEFT JOIN joins j ON j.tester_id = u.id
      GROUP BY u.id, u.name, u.points
      ORDER BY confirmed_tests DESC, u.points DESC, u.created_at ASC LIMIT 20`,
    user ? q`SELECT a.id, a.title, a.description, a.test_url, a.seats, a.status, a.created_at,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status IN ('pending','confirmed')) AS occupied,
        (SELECT count(*)::int FROM joins j WHERE j.app_id = a.id AND j.status = 'confirmed') AS confirmed
      FROM apps a WHERE a.owner_id = ${uid} ORDER BY a.created_at DESC` : Promise.resolve([]),
    user ? q`SELECT j.id, j.app_id, j.status, j.created_at, u.name AS tester_name, u.email AS tester_email
      FROM joins j JOIN apps a ON a.id = j.app_id JOIN users u ON u.id = j.tester_id
      WHERE a.owner_id = ${uid} ORDER BY j.created_at ASC` : Promise.resolve([]),
    user ? q`SELECT j.id, j.status, j.created_at, a.title, a.test_url, a.status AS app_status, u.name AS owner_name
      FROM joins j JOIN apps a ON a.id = j.app_id JOIN users u ON u.id = a.owner_id
      WHERE j.tester_id = ${uid} ORDER BY j.created_at DESC` : Promise.resolve([]),
    user ? q`SELECT amount, reason, created_at FROM ledger WHERE user_id = ${uid} ORDER BY created_at DESC, id DESC LIMIT 100` : Promise.resolve([]),
    user ? q`SELECT count(*)::int AS total, bool_or(day = ${today}::date) AS today FROM checkins WHERE user_id = ${uid}` : Promise.resolve([{ total: 0, today: false }]),
  ]);
  const appsWithTesters = myApps.map((a) => ({ ...a, testers: testers.filter((t) => t.app_id === a.id) }));
  return {
    user,
    market,
    leaderboard,
    myApps: appsWithTesters,
    myJoins,
    ledger,
    daily: { total: checkinRows[0]?.total || 0, today: Boolean(checkinRows[0]?.today), max: 14 },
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
        rows = await q`INSERT INTO users (name, email, pass, points) VALUES (${name}, ${email}, ${hashPassword(password)}, 50) RETURNING id, name, email, points`;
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
      const rows = await q`SELECT id, name, email, points, pass FROM users WHERE email = ${email}`;
      const found = rows[0];
      if (!found || !verifyPassword(password, found.pass)) throw new HttpError(401, 'البريد أو كلمة المرور غير صحيحة');
      const user = { id: found.id, name: found.name, email: found.email, points: found.points };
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

    if (action === 'publish') {
      const title = clean(body.title, 120);
      const description = clean(body.description, 1000);
      const testUrl = clean(body.testUrl, 500);
      const seats = Number(body.seats);
      if (title.length < 2) throw new HttpError(400, 'أدخل اسم التطبيق');
      if (!Number.isInteger(seats) || seats < 1 || seats > 100) throw new HttpError(400, 'عدد المختبِرين بين 1 و100');
      let parsed;
      try { parsed = new URL(testUrl); } catch { throw new HttpError(400, 'أدخل رابط اختبار صحيحًا يبدأ بـ https://'); }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new HttpError(400, 'رابط الاختبار يجب أن يبدأ بـ http أو https');
      const cost = seats * 10;
      const rows = await q`WITH u AS (
          UPDATE users SET points = points - ${cost} WHERE id = ${user.id} AND points >= ${cost} RETURNING id
        ), l AS (
          INSERT INTO ledger (user_id, amount, reason) SELECT id, ${-cost}, ${'نشر تطبيق: ' + title + ' (' + seats + ' مختبِر × 10 نقاط)'} FROM u RETURNING id
        )
        INSERT INTO apps (owner_id, title, description, test_url, seats)
        SELECT id, ${title}, ${description}, ${testUrl}, ${seats} FROM u RETURNING id`;
      if (!rows[0]) throw new HttpError(400, 'نقاطك لا تكفي: تحتاج ' + cost + ' نقطة لنشر هذا التطبيق');
      return send(res, 200, { message: 'نُشر تطبيقك في السوق وخصم ' + cost + ' نقطة', ...(await state(await currentUser(req))) });
    }

    if (action === 'join') {
      const appId = Number(body.appId);
      if (!Number.isInteger(appId)) throw new HttpError(400, 'تطبيق غير صحيح');
      const found = await q`SELECT owner_id, status FROM apps WHERE id = ${appId}`;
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
      return send(res, 200, { message: 'انضممت للاختبار. افتح رابط الاختبار وجرّب التطبيق، وستكسب 10 نقاط عند تأكيد صاحبه', ...(await state(await currentUser(req))) });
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
            RETURNING tester_id
          ), u AS (
            UPDATE users SET points = points + 10 WHERE id IN (SELECT tester_id FROM j) RETURNING id
          ), l AS (
            INSERT INTO ledger (user_id, amount, reason) SELECT tester_id, 10, 'مكافأة تأكيد اختبار تطبيق' FROM j RETURNING id
          )
          SELECT count(*)::int AS done FROM j`;
        if (!rows[0] || rows[0].done === 0) throw new HttpError(400, 'لا يمكن تأكيد هذا الطلب (ربما عولج مسبقًا)');
        return send(res, 200, { message: 'تم التأكيد، وحصل المختبِر على 10 نقاط', ...(await state(await currentUser(req))) });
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
          RETURNING id, seats
        ), occ AS (
          SELECT count(*)::int AS c FROM joins WHERE app_id IN (SELECT id FROM a) AND status IN ('pending','confirmed')
        ), refund AS (
          SELECT CASE WHEN EXISTS (SELECT 1 FROM a)
            THEN GREATEST((SELECT seats FROM a) - (SELECT c FROM occ), 0) * 10 ELSE 0 END AS amt
        ), u AS (
          UPDATE users SET points = points + (SELECT amt FROM refund)
          WHERE id = ${user.id} AND (SELECT amt FROM refund) > 0 RETURNING id
        ), l AS (
          INSERT INTO ledger (user_id, amount, reason)
          SELECT ${user.id}, amt, 'استرداد نقاط المقاعد الفارغة عند إغلاق تطبيق' FROM refund WHERE amt > 0 RETURNING id
        )
        SELECT EXISTS (SELECT 1 FROM a) AS ok, (SELECT amt FROM refund) AS refund`;
      if (!rows[0] || !rows[0].ok) throw new HttpError(400, 'لا يمكن إغلاق هذا التطبيق (ربما أُغلق مسبقًا)');
      const refund = Number(rows[0].refund || 0);
      return send(res, 200, {
        message: refund > 0 ? 'أُغلق التطبيق واسترددت ' + refund + ' نقطة عن المقاعد الفارغة. الطلبات المعلقة ما زالت قابلة للتأكيد أو الرفض.' : 'أُغلق التطبيق، ولا مقاعد فارغة للاسترداد. الطلبات المعلقة ما زالت قابلة للتأكيد أو الرفض.',
        ...(await state(await currentUser(req))),
      });
    }

    throw new HttpError(400, 'عملية غير معروفة');
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    return send(res, status, { error: status === 500 ? 'حدث خطأ في الخادم، حاول مرة أخرى' : e.message });
  }
}
