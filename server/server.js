require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const nodemailer = require('nodemailer');
const CHECKOUT = require('./checkout-config');
const PRODUCTS = require('./catalog-data'); // مؤقت لحد الـ database
const { OAuth2Client } = require('google-auth-library');
const compression = require('compression');

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 32) {
  console.error('JWT_SECRET ناقص أو قصير (لازم 32 حرف على الأقل). راجع ملف .env');
  process.exit(1);
}
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;
const SITE_URL = (process.env.SITE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const MAIL_USER = process.env.MAIL_USER || '';
const MAIL_PASS = (process.env.MAIL_APP_PASSWORD || '').replace(/\s/g, '');
const mailer = MAIL_USER && MAIL_PASS
  ? nodemailer.createTransport({ service: 'gmail', auth: { user: MAIL_USER, pass: MAIL_PASS } })
  : null;
const ALL_PERMS = ['products', 'orders', 'messages', 'banners'];
const isOwner = u => !!ADMIN_EMAIL && u.email === ADMIN_EMAIL;
const permsOf = u => (isOwner(u) ? ALL_PERMS : (Array.isArray(u.perms) ? u.perms.filter(p => ALL_PERMS.includes(p)) : []));
const isAdmin = u => isOwner(u) || permsOf(u).length > 0; // يقدر يدخل لوحة التحكم
const DB_FILE = path.join(__dirname, '..', 'data', 'users.json');
const COOKIE = 'token';
const DUMMY_HASH = bcrypt.hashSync('dummy-password', 12); // لتقليل الفرق الزمني عند إيميل غير موجود

/* ---------- تخزين بسيط في ملف JSON (للإنتاج الكبير استخدم قاعدة بيانات) ---------- */
let queue = Promise.resolve();
const readUsers = async () => {
  try { return JSON.parse(await fs.readFile(DB_FILE, 'utf8')); }
  catch { return []; }
};
const updateUsers = fn => (queue = queue.then(async () => {
  const users = await readUsers();
  const result = await fn(users);
  const tmp = DB_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(users, null, 2));
  await fs.rename(tmp, DB_FILE);
  return result;
}));

/* ---------- Helpers ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const publicUser = u => ({
  id: u.id, name: u.name, email: u.email,
  role: isAdmin(u) ? 'admin' : 'user',
  owner: isOwner(u), perms: permsOf(u)
});
const setCookie = (res, user) => {
  const token = jwt.sign({ sub: user.id }, SECRET, { expiresIn: '7d' });
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 7 * 24 * 3600 * 1000
  });
};
const auth = async (req, res, next) => {
  try {
    const { sub } = jwt.verify(req.cookies[COOKIE] || '', SECRET);
    const user = (await readUsers()).find(u => u.id === sub);
    if (!user) throw new Error();
    req.user = user;
    next();
  } catch { res.status(401).json({ error: 'unauthorized' }); }
};

/* ---------- App ---------- */
const app = express();
app.disable('x-powered-by');
app.use(compression());
app.use(express.json({ limit: '10kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' });
  next();
});

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 15, standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests' }
});

app.post('/api/register', limiter, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'invalid_name' });
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error: 'invalid_email' });
  if (password.length < 8 || password.length > 100) return res.status(400).json({ error: 'weak_password' });
  if (email === ADMIN_EMAIL) return res.status(409).json({ error: 'email_exists' });

  const passwordHash = await bcrypt.hash(password, 12);
  const user = await updateUsers(users => {
    if (users.some(u => u.email === email)) return null;
    const u = { id: crypto.randomUUID(), name, email, passwordHash, createdAt: new Date().toISOString() };
    users.push(u);
    return u;
  });
  if (!user) return res.status(409).json({ error: 'email_exists' });
  setCookie(res, user);
  res.status(201).json({ user: publicUser(user) });
});

app.post('/api/login', limiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const user = (await readUsers()).find(u => u.email === email);
  const ok = await bcrypt.compare(password, user && user.passwordHash ? user.passwordHash : DUMMY_HASH);
  if (!user || !user.passwordHash || !ok) return res.status(401).json({ error: 'invalid_credentials' });
  setCookie(res, user);
  res.json({ user: publicUser(user) });
});

app.post('/api/logout', (req, res) => {
  res.clearCookie(COOKIE);
  res.json({ ok: true });
});

app.get('/api/config', (req, res) => res.json({ googleClientId: GOOGLE_CLIENT_ID }));

app.post('/api/auth/google', limiter, async (req, res) => {
  if (!googleClient) return res.status(503).json({ error: 'google_failed' });

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: String(req.body.credential || ''),
      audience: GOOGLE_CLIENT_ID
    });
    payload = ticket.getPayload();
  } catch (err) {
    console.error('Google verify failed:', err.message);
    return res.status(401).json({ error: 'google_failed' });
  }
  if (!payload || !payload.email || payload.email_verified !== true) {
    return res.status(401).json({ error: 'google_unverified' });
  }

  const email = payload.email.toLowerCase();
  const name = String(payload.name || email.split('@')[0]).trim().slice(0, 60);

  const user = await updateUsers(users => {
    let u = users.find(x => x.email === email);
    if (!u) {
      u = { id: crypto.randomUUID(), name, email, passwordHash: null, googleId: payload.sub, createdAt: new Date().toISOString() };
      users.push(u);
    } else if (!u.googleId) {
      u.googleId = payload.sub;
    }
    return u;
  });

  setCookie(res, user);
  res.json({ user: publicUser(user) });
});

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

/* ---------- رسائل "اتصل بنا" ---------- */
const MSG_FILE = path.join(__dirname, '..', 'data', 'messages.json');
let msgQueue = Promise.resolve();
const saveMessage = m => (msgQueue = msgQueue.then(async () => {
  let list = [];
  try { list = JSON.parse(await fs.readFile(MSG_FILE, 'utf8')); } catch {}
  list.push(m);
  await fs.writeFile(MSG_FILE, JSON.stringify(list, null, 2));
}));

function normalizePhone(input) {
  let s = String(input || '').trim()
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/[\s\-().]/g, '');
  if (!s) return '';
  if (s.startsWith('+20')) s = '0' + s.slice(3);
  else if (s.startsWith('0020')) s = '0' + s.slice(4);
  else if (/^20\d{9,10}$/.test(s)) s = '0' + s.slice(2);
  const mobile = /^01[0125]\d{8}$/;
  const landline = /^(02\d{8}|03\d{7}|0[4-9]\d{8})$/;
  return mobile.test(s) || landline.test(s) ? s : null; // null = غير صحيح
}

app.post('/api/contact', limiter, async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
    const phone = normalizePhone(req.body.phone);
  const message = String(req.body.message || '').trim();
  if (name.length < 2 || name.length > 60) return res.status(400).json({ error: 'invalid_name' });
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error: 'invalid_email' });
  if (phone === null) return res.status(400).json({ error: 'invalid_phone' });
  if (message.length < 5 || message.length > 2000) return res.status(400).json({ error: 'invalid_message' });
  try {
    await saveMessage({ id: crypto.randomUUID(), name, email, phone, message, createdAt: new Date().toISOString() });
    res.status(201).json({ ok: true });
  } catch {
    res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- لوحة الأدمن ---------- */
const readMessages = async () => {
  try { return JSON.parse(await fs.readFile(MSG_FILE, 'utf8')); }
  catch { return []; }
};
const updateMessages = fn => {
  const run = msgQueue.catch(() => {}).then(async () => {
    const list = await readMessages();
    const result = await fn(list);
    await fs.writeFile(MSG_FILE, JSON.stringify(list, null, 2));
    return result;
  });
  msgQueue = run.catch(() => {});
  return run;
};

// المالك بيدخل كل حاجة. المساعد بس بيدخل على اللي اتفتحله. وأي مسار تاني (زي المستخدمين) للمالك بس
const requireAdmin = (req, res, next) => {
  if (isOwner(req.user)) return next();
  const area = /^\/api\/admin\/(products|orders|messages|banners)(\/|$)/.exec(req.path);
  const open = req.path === '/api/admin/stats' || req.path === '/api/admin/password';
  const ok = open ? isAdmin(req.user) : (area ? permsOf(req.user).includes(area[1]) : false);
  ok ? next() : res.status(403).json({ error: 'forbidden' });
};
const adminOnly = [auth, requireAdmin];

app.get('/api/admin/stats', adminOnly, async (req, res) => {
  const [users, msgs, ords] = await Promise.all([readUsers(), readMessages(), orders.read()]);
  res.json({
    users: users.length,
    messages: msgs.length,
    unread: msgs.filter(m => !m.read).length,
    orders: ords.length,
    newOrders: ords.filter(o => o.status === 'new').length
  });
});

app.get('/api/admin/messages', adminOnly, async (req, res) => {
  res.json({ messages: (await readMessages()).reverse() }); // الأحدث الأول
});

app.patch('/api/admin/messages/:id', adminOnly, async (req, res) => {
  const read = req.body.read !== false;
  const ok = await updateMessages(list => {
    const m = list.find(x => x.id === req.params.id);
    if (!m) return false;
    m.read = read;
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' });
});

app.delete('/api/admin/messages/:id', adminOnly, async (req, res) => {
  const ok = await updateMessages(list => {
    const i = list.findIndex(x => x.id === req.params.id);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' });
});

app.get('/api/admin/users', adminOnly, async (req, res) => {
  const users = (await readUsers()).map(u => ({
    id: u.id, name: u.name, email: u.email,
    owner: isOwner(u), perms: isOwner(u) ? [] : permsOf(u), createdAt: u.createdAt
  }));
  res.json({ users: users.reverse() });
});

app.delete('/api/admin/users/:id', adminOnly, async (req, res) => {
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'cannot_delete_self' });
  const result = await updateUsers(users => {
    const i = users.findIndex(u => u.id === req.params.id);
    if (i < 0) return 'not_found';
    if (isOwner(users[i])) return 'is_admin';
    users.splice(i, 1);
    return 'ok';
  });
  if (result === 'ok') return res.json({ ok: true });
  res.status(result === 'not_found' ? 404 : 400).json({ error: result });
});

app.patch('/api/admin/users/:id/perms', adminOnly, async (req, res) => {
  if (!Array.isArray(req.body.perms)) return res.status(400).json({ error: 'invalid_perms' });
  const perms = [...new Set(req.body.perms.filter(p => ALL_PERMS.includes(p)))];
  const result = await updateUsers(users => {
    const u = users.find(x => x.id === req.params.id);
    if (!u) return 'not_found';
    if (isOwner(u)) return 'is_owner';
    u.perms = perms;
    return 'ok';
  });
  if (result === 'ok') return res.json({ ok: true });
  res.status(result === 'not_found' ? 404 : 400).json({ error: result });
});

app.post('/api/admin/password', limiter, adminOnly, async (req, res) => {
  const current = String(req.body.current || '');
  const next = String(req.body.next || '');
  if (next.length < 8 || next.length > 100) return res.status(400).json({ error: 'weak_password' });
  if (!req.user.passwordHash || !(await bcrypt.compare(current, req.user.passwordHash))) {
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  const passwordHash = await bcrypt.hash(next, 12);
  await updateUsers(users => {
    const u = users.find(x => x.id === req.user.id);
    if (u) u.passwordHash = passwordHash;
  });
  res.json({ ok: true });
});

/* ---------- البانر ---------- */
const BANNERS_FILE = path.join(__dirname, '..', 'data', 'banners.json');
const BANNER_DIR = path.join(__dirname, '..', 'public', 'uploads', 'banners');
let bannerQueue = Promise.resolve();
const readBanners = async () => {
  try { return JSON.parse(await fs.readFile(BANNERS_FILE, 'utf8')); }
  catch { return []; }
};
const updateBanners = fn => {
  const run = bannerQueue.catch(() => {}).then(async () => {
    const list = await readBanners();
    const result = await fn(list);
    await fs.writeFile(BANNERS_FILE, JSON.stringify(list, null, 2));
    return result;
  });
  bannerQueue = run.catch(() => {});
  return run;
};

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 2 } });
const bannerFiles = upload.fields([{ name: 'desktop', maxCount: 1 }, { name: 'mobile', maxCount: 1 }]);
const handleUpload = (req, res, next) => bannerFiles(req, res, err =>
  err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'upload_failed' }) : next());

// بنتأكد من نوع الصورة من محتواها مش من اسمها
function detectExt(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'png';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return null;
}
const validImages = files => [files.desktop?.[0], files.mobile?.[0]].every(f => !f || detectExt(f.buffer));
async function saveImage(file) {
  const ext = detectExt(file.buffer);
  await fs.mkdir(BANNER_DIR, { recursive: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  await fs.writeFile(path.join(BANNER_DIR, name), file.buffer);
  return `/uploads/banners/${name}`;
}
async function removeImage(url) {
  if (!url || !url.startsWith('/uploads/banners/')) return;
  await fs.unlink(path.join(BANNER_DIR, path.basename(url))).catch(() => {});
}

app.get('/api/admin/banners', adminOnly, async (req, res) => {
  res.json({ banners: await readBanners() });
});

// للزوار: البانرات الظاهرة فقط
app.get('/api/banners', async (req, res) => {
  const list = (await readBanners())
    .filter(b => b.active && b.desktop)
    .map(({ id, desktop, mobile }) => ({ id, desktop, mobile }));
  res.json({ banners: list });
});

// للأدمن
app.post('/api/admin/banners', adminOnly, handleUpload, async (req, res) => {
  const files = req.files || {};
  if (!files.desktop) return res.status(400).json({ error: 'banner_empty' });
  if (!validImages(files)) return res.status(400).json({ error: 'bad_image' });
  try {
    const desktop = await saveImage(files.desktop[0]);
    const mobile = files.mobile ? await saveImage(files.mobile[0]) : '';
    const banner = await updateBanners(list => {
      const b = { id: crypto.randomUUID(), active: req.body.active !== 'false', desktop, mobile, createdAt: new Date().toISOString() };
      list.push(b);
      return b;
    });
    res.status(201).json({ banner });
  } catch { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/admin/banners/:id', adminOnly, handleUpload, async (req, res) => {
  const files = req.files || {};
  if (!validImages(files)) return res.status(400).json({ error: 'bad_image' });
  try {
    const desktop = files.desktop ? await saveImage(files.desktop[0]) : null;
    const mobile = files.mobile ? await saveImage(files.mobile[0]) : null;
    const removed = [];
    const banner = await updateBanners(list => {
      const b = list.find(x => x.id === req.params.id);
      if (!b) return null;
      b.active = req.body.active !== 'false';
      if (desktop) { removed.push(b.desktop); b.desktop = desktop; }
      if (mobile) { removed.push(b.mobile); b.mobile = mobile; }
      else if (req.body.removeMobile === 'true') { removed.push(b.mobile); b.mobile = ''; }
      return b;
    });
    if (!banner) {
      await removeImage(desktop); await removeImage(mobile);
      return res.status(404).json({ error: 'not_found' });
    }
    await Promise.all(removed.map(removeImage));
    res.json({ banner });
  } catch { res.status(500).json({ error: 'server_error' }); }
});

app.patch('/api/admin/banners/:id', adminOnly, async (req, res) => {
  const ok = await updateBanners(list => {
    const b = list.find(x => x.id === req.params.id);
    if (!b) return false;
    b.active = req.body.active === true;
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' });
});

app.patch('/api/admin/banners/:id/move', adminOnly, async (req, res) => {
  const dir = req.body.dir === -1 ? -1 : 1;
  const ok = await updateBanners(list => {
    const i = list.findIndex(x => x.id === req.params.id);
    if (i < 0) return false;
    const j = i + dir;
    if (j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' });
});

app.delete('/api/admin/banners/:id', adminOnly, async (req, res) => {
  const removed = await updateBanners(list => {
    const i = list.findIndex(x => x.id === req.params.id);
    return i < 0 ? null : list.splice(i, 1)[0];
  });
  if (!removed) return res.status(404).json({ error: 'not_found' });
  await removeImage(removed.desktop);
  await removeImage(removed.mobile);
  res.json({ ok: true });
});

/* ---------- نسيت كلمة المرور ---------- */
function makeStore(file) {
  let queue = Promise.resolve();
  const read = async () => {
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch { return []; }
  };
  const update = fn => {
    const run = queue.catch(() => {}).then(async () => {
      const list = await read();
      const result = await fn(list);
      await fs.writeFile(file, JSON.stringify(list, null, 2));
      return result;
    });
    queue = run.catch(() => {});
    return run;
  };
  return { read, update };
}
const resets = makeStore(path.join(__dirname, '..', 'data', 'resets.json'));
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

async function sendResetMail(user, link, lng) {
  if (!mailer) {
    if (!IS_PROD) console.log(`\n[تجربة] رابط استرجاع كلمة المرور لـ ${user.email}:\n${link}\n`);
    else console.warn('إعدادات الإيميل ناقصة، مفيش إيميل اتبعت.');
    return;
  }
  const ar = lng !== 'en';
  await mailer.sendMail({
    from: `"سيراميكا الزهراء | Ceramica El-Zahraa" <${MAIL_USER}>`,
    to: user.email,
    subject: ar ? 'استرجاع كلمة المرور' : 'Reset your password',
    text: ar
      ? `أهلاً ${user.name}،\n\nعشان تغيّر كلمة المرور افتح الرابط ده (صالح لمدة ساعة واحدة):\n${link}\n\nلو أنت ماطلبتش ده، تجاهل الرسالة وحسابك في أمان.`
      : `Hello ${user.name},\n\nOpen this link to choose a new password (valid for one hour):\n${link}\n\nIf you did not request this, ignore this email and your account stays safe.`
  });
}

app.post('/api/forgot', limiter, async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const lng = req.body.lang === 'en' ? 'en' : 'ar';
  if (!EMAIL_RE.test(email) || email.length > 120) return res.status(400).json({ error: 'invalid_email' });

  res.json({ ok: true }); // نفس الرد دايماً، سواء الإيميل مسجل أو لأ

  try {
    const user = (await readUsers()).find(u => u.email === email);
    if (!user) return;
    const token = crypto.randomBytes(32).toString('hex');
    await resets.update(list => {
      const keep = list.filter(r => r.userId !== user.id && r.expires > Date.now());
      list.length = 0;
      list.push(...keep, { hash: sha256(token), userId: user.id, expires: Date.now() + 60 * 60 * 1000 });
    });
    await sendResetMail(user, `${SITE_URL}/reset.html?token=${token}`, lng);
  } catch (err) {
    console.error('forgot failed:', err.message);
  }
});

app.post('/api/reset', limiter, async (req, res) => {
  const token = String(req.body.token || '');
  const password = String(req.body.password || '');
  if (password.length < 8 || password.length > 100) return res.status(400).json({ error: 'weak_password' });
  if (!/^[a-f0-9]{64}$/.test(token)) return res.status(400).json({ error: 'invalid_token' });

  const hash = sha256(token);
  const userId = await resets.update(list => {
    const i = list.findIndex(r => r.hash === hash && r.expires > Date.now());
    if (i < 0) return null;
    const { userId } = list[i];
    for (let k = list.length - 1; k >= 0; k--) if (list[k].userId === userId) list.splice(k, 1);
    return userId;
  });
  if (!userId) return res.status(400).json({ error: 'invalid_token' });

  const passwordHash = await bcrypt.hash(password, 12);
  await updateUsers(users => {
    const u = users.find(x => x.id === userId);
    if (u) u.passwordHash = passwordHash;
  });
  res.json({ ok: true });
});

/* ---------- المنتجات والطلبات ---------- */
const orders = makeStore(path.join(__dirname, '..', 'data', 'orders.json'));

const round2 = n => Math.round(n * 100) / 100;
const unitPrice = p => (p.type === 'tile' ? round2(p.price * p.tile.perBox) : p.price);

app.get('/api/products', async (req, res) => res.json({ products: await getProducts() }));

app.get('/api/checkout-config', (req, res) => res.json({
  governorates: CHECKOUT.governorates,
  shippingFee: CHECKOUT.shippingFee,
  pickup: CHECKOUT.pickup,
  payments: CHECKOUT.payments,
  instapayNumber: CHECKOUT.instapayNumber
}));

async function optionalUser(req) {
  try {
    const { sub } = jwt.verify(req.cookies[COOKIE] || '', SECRET);
    return (await readUsers()).find(u => u.id === sub) || null;
  } catch { return null; }
}

function orderMails(o, lng) {
  const egp = (n, ar) => `${Number(n).toLocaleString('en-US')} ${ar ? 'جنيه' : 'EGP'}`;
  const itemsTxt = ar => o.items.map(i =>
    `- ${ar ? i.name.ar : i.name.en} × ${i.qty}${i.tile ? ` (${i.tile.area} ${ar ? 'م²' : 'm²'})` : ''} = ${egp(i.line, ar)}`).join('\n');
  const totalsTxt = ar => [
    `${ar ? 'إجمالي المنتجات' : 'Subtotal'}: ${egp(o.subtotal, ar)}`,
    o.shippingPending
      ? (ar ? 'التوصيل: يتحدد عند تأكيد الطلب' : 'Delivery: to be confirmed')
      : `${ar ? 'التوصيل' : 'Delivery'}: ${egp(o.shippingFee, ar)}`,
    `${ar ? 'الإجمالي' : 'Total'}: ${egp(o.total, ar)}`
  ].join('\n');
  const c = o.customer;
  const where = ar => o.shipping === 'pickup'
    ? (ar ? 'استلام من المعرض' : 'Pickup from the showroom')
    : `${ar ? o.address.governorate.ar : o.address.governorate.en} - ${o.address.city} - ${o.address.street}`;
  const payTxt = ar => o.payment === 'instapay' ? (ar ? 'إنستاباي' : 'InstaPay') : (ar ? 'نقداً عند الاستلام' : 'Cash on delivery');

  const admin = {
    subject: `طلب جديد ${o.id}`,
    text: `طلب جديد ${o.id}\n\nالعميل: ${c.firstName} ${c.lastName}\nالتليفون: ${c.phone}\nالإيميل: ${c.email}\nالاستلام: ${where(true)}\nالدفع: ${payTxt(true)}\n${c.notes ? `ملاحظات: ${c.notes}\n` : ''}\nالمنتجات:\n${itemsTxt(true)}\n\n${totalsTxt(true)}`
  };

  const ar = lng !== 'en';
  let payNote = ar ? 'هتدفع نقداً عند الاستلام.' : 'You will pay cash on delivery.';
  if (o.payment === 'instapay') {
    payNote = o.shippingPending
      ? (ar ? `بعد ما نتصل بيك ونأكد المبلغ النهائي، حوّل على إنستاباي رقم ${CHECKOUT.instapayNumber} وابعت صورة التحويل مع رقم الطلب على واتساب.`
            : `After we call you and confirm the final amount, transfer via InstaPay to ${CHECKOUT.instapayNumber} and send the receipt with your order number on WhatsApp.`)
      : (ar ? `حوّل ${egp(o.total, true)} على إنستاباي رقم ${CHECKOUT.instapayNumber} وابعت صورة التحويل مع رقم الطلب على واتساب.`
            : `Transfer ${egp(o.total, false)} via InstaPay to ${CHECKOUT.instapayNumber} and send the receipt with your order number on WhatsApp.`);
  }
  const customer = {
    subject: ar ? `تأكيد استلام طلبك ${o.id}` : `We received your order ${o.id}`,
    text: ar
      ? `أهلاً ${c.firstName}،\n\nاستلمنا طلبك رقم ${o.id}، وهنتصل بيك على ${c.phone} لتأكيده.\n\nالاستلام: ${where(true)}\n\nالمنتجات:\n${itemsTxt(true)}\n\n${totalsTxt(true)}\n\n${payNote}\n\nشكراً لاختيارك سيراميكا الزهراء.`
      : `Hello ${c.firstName},\n\nWe received your order ${o.id} and will call you on ${c.phone} to confirm it.\n\nReceiving: ${where(false)}\n\nItems:\n${itemsTxt(false)}\n\n${totalsTxt(false)}\n\n${payNote}\n\nThank you for choosing Ceramica El-Zahraa.`
  };
  return { admin, customer };
}

async function notifyOrder(o, lng) {
  const { admin, customer } = orderMails(o, lng);
  if (!mailer) {
    if (!IS_PROD) console.log(`\n[تجربة] طلب جديد:\n${admin.text}\n`);
    else console.warn('إعدادات الإيميل ناقصة، مفيش إيميل اتبعت للطلب', o.id);
    return;
  }
  const from = `"سيراميكا الزهراء | Ceramica El-Zahraa" <${MAIL_USER}>`;
  const results = await Promise.allSettled([
    mailer.sendMail({ from, to: MAIL_USER, subject: admin.subject, text: admin.text }),
    mailer.sendMail({ from, to: o.customer.email, subject: customer.subject, text: customer.text })
  ]);
  results.forEach(r => { if (r.status === 'rejected') console.error('order mail failed:', r.reason && r.reason.message); });
}

const orderLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'too_many_requests' }
});

app.post('/api/orders', orderLimiter, async (req, res) => {
  const b = req.body || {};
  const c = b.customer || {};
  const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);

  // المنتجات: السعر بييجي من السيرفر مش من المتصفح
  const raw = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
  const merged = new Map();
  for (const it of raw) {
    const id = String((it && it.id) || '');
    const qty = Math.floor(Number(it && it.qty));
    if (!id || !(qty > 0)) return res.status(400).json({ error: 'invalid_items' });
    merged.set(id, Math.min((merged.get(id) || 0) + qty, 9999));
  }
  if (!merged.size) return res.status(400).json({ error: 'invalid_items' });

  const live = await getProducts();
  const lines = [];
  for (const [id, qty] of merged) {
    const p = live.find(x => x.id === id);
    if (!p) return res.status(400).json({ error: 'invalid_items' });
    if (p.stock <= 0 || qty > p.stock) return res.status(409).json({ error: 'out_of_stock' });
    const unit = unitPrice(p);
    lines.push({
      id, name: p.name, brand: p.brand, qty, unit, line: round2(unit * qty),
      ...(p.type === 'tile' ? { tile: { size: p.tile.size, perBox: p.tile.perBox, area: round2(qty * p.tile.perBox) } } : {})
    });
  }

  // بيانات العميل
  const firstName = clean(c.firstName, 40);
  const lastName = clean(c.lastName, 40);
  const email = clean(c.email, 120).toLowerCase();
  const phone = normalizePhone(c.phone);
  if (firstName.length < 2 || lastName.length < 2) return res.status(400).json({ error: 'invalid_name' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'invalid_email' });
  if (!phone) return res.status(400).json({ error: 'invalid_phone' });

  // الاستلام والدفع
  const shipping = b.shipping === 'pickup' ? 'pickup' : 'delivery';
  if (shipping === 'pickup' && !CHECKOUT.pickup) return res.status(400).json({ error: 'invalid_shipping' });
  let address = null;
  if (shipping === 'delivery') {
    const gov = CHECKOUT.governorates.find(g => g.id === c.governorate);
    if (!gov) return res.status(400).json({ error: 'area_not_covered' });
    const city = clean(c.city, 80);
    const street = clean(c.address, 200);
    if (city.length < 2 || street.length < 5) return res.status(400).json({ error: 'invalid_address' });
    address = { governorate: { id: gov.id, ar: gov.ar, en: gov.en }, city, street };
  }
  const payment = CHECKOUT.payments.includes(b.payment) ? b.payment : null;
  if (!payment) return res.status(400).json({ error: 'invalid_payment' });

  const subtotal = round2(lines.reduce((s, l) => s + l.line, 0));
  const feeIsSet = typeof CHECKOUT.shippingFee === 'number';
  const shippingFee = shipping === 'delivery' && feeIsSet ? CHECKOUT.shippingFee : 0;
  const shippingPending = shipping === 'delivery' && !feeIsSet;
  const total = round2(subtotal + shippingFee);

  const user = await optionalUser(req);
  try {
    const order = await orders.update(list => {
      const last = list.reduce((m, o) => Math.max(m, Number(String(o.id).replace(/\D/g, '')) || 0), 1000);
      const o = {
        id: `ZH-${last + 1}`, createdAt: new Date().toISOString(), status: 'new',
        items: lines, subtotal, shippingFee, shippingPending, total, shipping, payment,
        customer: { firstName, lastName, email, phone, notes: clean(c.notes, 300) },
        address, userId: user ? user.id : null
      };
      list.push(o);
      return o;
    });
    try { await adjustStock(order.items, -1); } catch (err) { console.error('stock adjust failed:', err.message); }
    notifyOrder(order, b.lang === 'en' ? 'en' : 'ar').catch(err => console.error('notify failed:', err.message));
    res.status(201).json({ order: {
      id: order.id, items: order.items, subtotal, shippingFee, shippingPending, total,
      shipping, payment, phone, email
    } });
  } catch {
    res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- طلبات لوحة التحكم ---------- */
app.get('/api/admin/orders', adminOnly, async (req, res) => {
  res.json({ orders: (await orders.read()).reverse() });
});

app.patch('/api/admin/orders/:id', adminOnly, async (req, res) => {
  const status = String(req.body.status || '');
  if (!['new', 'processing', 'shipped', 'delivered', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'invalid_status' });
  }
  let prev = null, items = [];
  const ok = await orders.update(list => {
    const o = list.find(x => x.id === req.params.id);
    if (!o) return false;
    prev = o.status;
    items = o.items;
    o.status = status;
    return true;
  });
  if (!ok) return res.status(404).json({ error: 'not_found' });
  // الإلغاء بيرجّع المخزون، ولو الطلب رجع بعد الإلغاء بيتخصم تاني
  try {
    if (prev !== status && status === 'cancelled') await adjustStock(items, +1);
    else if (prev === 'cancelled' && status !== 'cancelled') await adjustStock(items, -1);
  } catch (err) { console.error('stock adjust failed:', err.message); }
  res.json({ ok: true });
});

/* ---------- المنتجات (بتتضاف من لوحة التحكم) ---------- */
const products = makeStore(path.join(__dirname, '..', 'data', 'products.json'));
const PRODUCT_DIR = path.join(__dirname, '..', 'public', 'uploads', 'products');
const FINISHES = {
  glossy: { ar: 'لامع', en: 'Glossy' }, matte: { ar: 'مطفي', en: 'Matte' },
  satin: { ar: 'ساتان', en: 'Satin' }, rustic: { ar: 'خشن', en: 'Rustic' }
};
const PRODUCT_TONES = ['#cdbfa8', '#a9a39a', '#e4dccf', '#b7aa94', '#d9cbb4', '#c2b8a6'];

// لحد ما تضيف أول منتج حقيقي، الموقع بيعرض المنتجات التجريبية
async function getProducts() {
  const real = await products.read();
  if (!real.length) return PRODUCTS;
  return real.filter(p => p.active).reverse(); // الأحدث الأول
}

// خصم المخزون لما طلب يتعمل ورده لو اتلغى (للمنتجات الحقيقية بس)
async function adjustStock(items, sign) {
  if (!(await products.read()).length) return;
  await products.update(list => {
    items.forEach(i => {
      const p = list.find(x => x.id === i.id);
      if (p) p.stock = Math.max(0, p.stock + sign * i.qty);
    });
  });
}

const productUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 5 } }).array('images', 5);
const handleProductUpload = (req, res, next) => productUpload(req, res, err =>
  err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'file_too_large' : 'upload_failed' }) : next());

async function saveProductImage(file) {
  const ext = detectExt(file.buffer);
  await fs.mkdir(PRODUCT_DIR, { recursive: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  await fs.writeFile(path.join(PRODUCT_DIR, name), file.buffer);
  return `/uploads/products/${name}`;
}
async function removeProductImage(url) {
  if (!url || !url.startsWith('/uploads/products/')) return;
  await fs.unlink(path.join(PRODUCT_DIR, path.basename(url))).catch(() => {});
}
const cleanupImages = urls => Promise.all(urls.map(removeProductImage));

const latin = s => String(s ?? '').replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const numOf = v => { const s = latin(v).replace(',', '.').trim(); return s === '' ? NaN : Number(s); };

function parseProduct(b) {
  const clean = (v, max) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max);
  const slugRe = /^[a-z0-9-]{1,80}$/;
  const nameAr = clean(b.name_ar, 120);
  const nameEn = clean(b.name_en, 120) || nameAr;
  const brand = clean(b.brand, 60);
  const brandEn = clean(b.brand_en, 60);
  const cat = clean(b.cat, 40);
  const sub = clean(b.sub, 80);
  if (nameAr.length < 2) return { error: 'invalid_name' };
  if (!brand) return { error: 'invalid_brand' };
  if (!slugRe.test(cat) || (sub && !slugRe.test(sub))) return { error: 'invalid_category' };

  const price = numOf(b.price), old = numOf(b.old), stock = numOf(b.stock);
  if (!(price > 0 && price <= 10000000)) return { error: 'invalid_price' };
  if (!Number.isInteger(stock) || stock < 0 || stock > 999999) return { error: 'invalid_stock' };

  const data = {
    cat, sub, brand, brandEn, type: b.type === 'tile' ? 'tile' : 'item',
    name: { ar: nameAr, en: nameEn },
    price: round2(price), old: old > price ? round2(old) : 0,
    stock, active: b.active !== 'false'
  };

  if (data.type === 'tile') {
    const m = latin(b.size).replace(/\s/g, '').replace(/[xX*]/g, '×').match(/^(\d{1,3}(?:\.\d)?)×(\d{1,3}(?:\.\d)?)$/);
    if (!m) return { error: 'invalid_size' };
    const finish = FINISHES[b.finish];
    if (!finish) return { error: 'invalid_finish' };
    const perBox = numOf(b.perBox);
    if (!(perBox > 0 && perBox <= 20)) return { error: 'invalid_perbox' };
    const pcs = numOf(b.pcs);
    data.tile = {
      size: `${Number(m[1])}×${Number(m[2])}`, finish, perBox: round2(perBox),
      pcs: Number.isInteger(pcs) && pcs > 0 && pcs <= 200 ? pcs : 0
    };
    data.use = b.use === 'wall' ? 'wall' : 'floor';
  }
  return { data };
}

app.get('/api/admin/products', adminOnly, async (req, res) => {
  const real = await products.read();
  res.json({ products: real.slice().reverse(), demo: real.length === 0 });
});

app.post('/api/admin/products', adminOnly, handleProductUpload, async (req, res) => {
  const { data, error } = parseProduct(req.body);
  if (error) return res.status(400).json({ error });
  const files = req.files || [];
  if (files.some(f => !detectExt(f.buffer))) return res.status(400).json({ error: 'bad_image' });
  try {
    const images = [];
    for (const f of files) images.push(await saveProductImage(f));
    const product = await products.update(list => {
      const p = {
        id: `p-${crypto.randomBytes(4).toString('hex')}`, ...data, images,
        tone: PRODUCT_TONES[Math.floor(Math.random() * PRODUCT_TONES.length)],
        createdAt: new Date().toISOString()
      };
      list.push(p);
      return p;
    });
    res.status(201).json({ product });
  } catch { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/admin/products/:id', adminOnly, handleProductUpload, async (req, res) => {
  const { data, error } = parseProduct(req.body);
  if (error) return res.status(400).json({ error });
  const files = req.files || [];
  if (files.some(f => !detectExt(f.buffer))) return res.status(400).json({ error: 'bad_image' });
  const toRemove = [].concat(req.body.removeImages || []).map(String);
  try {
    const added = [];
    for (const f of files) added.push(await saveProductImage(f));
    let removed = [];
    const result = await products.update(list => {
      const p = list.find(x => x.id === req.params.id);
      if (!p) return { error: 'not_found' };
      const keep = (p.images || []).filter(u => !toRemove.includes(u));
      if (keep.length + added.length > 5) return { error: 'too_many_images' };
      removed = (p.images || []).filter(u => toRemove.includes(u));
      delete p.tile;
      delete p.use;
      Object.assign(p, data, { images: [...keep, ...added] });
      return { product: p };
    });
    if (result.error) {
      await cleanupImages(added);
      return res.status(result.error === 'not_found' ? 404 : 400).json({ error: result.error });
    }
    await cleanupImages(removed);
    res.json({ product: result.product });
  } catch { res.status(500).json({ error: 'server_error' }); }
});

app.patch('/api/admin/products/:id', adminOnly, async (req, res) => {
  const ok = await products.update(list => {
    const p = list.find(x => x.id === req.params.id);
    if (!p) return false;
    p.active = req.body.active === true;
    return true;
  });
  ok ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' });
});

app.delete('/api/admin/products/:id', adminOnly, async (req, res) => {
  const removed = await products.update(list => {
    const i = list.findIndex(x => x.id === req.params.id);
    return i < 0 ? null : list.splice(i, 1)[0];
  });
  if (!removed) return res.status(404).json({ error: 'not_found' });
  await cleanupImages(removed.images || []);
  res.json({ ok: true });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'not_found' }));

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// صور المنتجات والبانر: اسم الملف عشوائي ومبيتغيّرش، فبتتخزن في المتصفح سنة
app.use('/uploads', express.static(path.join(PUBLIC_DIR, 'uploads'), { maxAge: '365d', immutable: true }));
// صور الموقع (الأقسام، اللوجو...): بتتخزن أسبوع
app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { maxAge: '7d' }));
app.use(express.static(PUBLIC_DIR));

app.use((req, res) => res.status(404).sendFile(path.join(__dirname, '..', 'public', '404.html')));

async function seedAdmin() {
  if (!ADMIN_EMAIL) return;
  const exists = (await readUsers()).some(u => u.email === ADMIN_EMAIL);
  if (exists) return;
  if (ADMIN_PASSWORD.length < 8) {
    console.warn('ADMIN_PASSWORD ناقص أو أقل من 8 أحرف، فمش هيتعمل حساب الأدمن.');
    return;
  }
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 12);
  await updateUsers(users => {
    users.push({
      id: crypto.randomUUID(),
      name: 'سيراميكا الزهراء',
      email: ADMIN_EMAIL,
      passwordHash,
      createdAt: new Date().toISOString()
    });
  });
  console.log('تم إنشاء حساب الأدمن:', ADMIN_EMAIL);
}

seedAdmin()
  .catch(err => console.error('فشل إنشاء حساب الأدمن:', err))
  .then(() => app.listen(PORT, () => console.log(`الموقع شغال على http://localhost:${PORT}`)));
