const express = require('express');
const { createServer } = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const QRCode = require('qrcode');

// Local development convenience: loads .env when present. No-op on Render,
// where variables are injected by the platform.
try {
  require('dotenv').config();
} catch (e) {
  // dotenv is optional; environment variables may be set directly.
}

// =====================
// CONFIGURATION
// =====================

const CONFIG = {
  googleScriptUrl: (process.env.GOOGLE_SCRIPT_URL || '').trim(),
  adminUsername: (process.env.ADMIN_USERNAME || '').trim(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  sessionTtlHours: Number(process.env.SESSION_TTL_HOURS || 12),
  corsOrigin: (process.env.CORS_ORIGIN || '').trim()
};

const PORT = process.env.PORT || 3000;
const SESSION_COOKIE = 'ers_session';
const SESSION_TTL_MS = CONFIG.sessionTtlHours * 60 * 60 * 1000;

// Fail loudly in the logs, but keep serving: the public registration form
// still works without the admin credentials, and a crash would take the
// whole event down.
function reportConfig() {
  const missing = [];
  if (!CONFIG.googleScriptUrl) missing.push('GOOGLE_SCRIPT_URL');
  if (!CONFIG.adminUsername) missing.push('ADMIN_USERNAME');
  if (!CONFIG.adminPassword) missing.push('ADMIN_PASSWORD');
  if (!CONFIG.sessionSecret) missing.push('SESSION_SECRET');
  if (CONFIG.sessionSecret && CONFIG.sessionSecret.length < 32) {
    console.warn('⚠️  SESSION_SECRET is shorter than 32 characters; use a longer random value.');
  }
  if (missing.length) {
    console.warn('⚠️  Missing environment variables: ' + missing.join(', '));
    if (missing.includes('GOOGLE_SCRIPT_URL')) {
      console.warn('    Data endpoints will return 503 until it is set.');
    }
    if (missing.some((k) => k.startsWith('ADMIN_') || k === 'SESSION_SECRET')) {
      console.warn('    Admin login is disabled until ADMIN_USERNAME, ADMIN_PASSWORD and SESSION_SECRET are set.');
    }
  }
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: CONFIG.corsOrigin
    ? { origin: CONFIG.corsOrigin.split(',').map((o) => o.trim()), credentials: true }
    : undefined
});

// Middleware
if (CONFIG.corsOrigin) {
  app.use(cors({ origin: CONFIG.corsOrigin.split(',').map((o) => o.trim()), credentials: true }));
}
app.use(express.json({ limit: '100kb' }));
app.set('trust proxy', true);

// =====================
// SESSION / AUTHENTICATION
// =====================

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  const out = {};
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx < 0) return;
    const key = pair.slice(0, idx).trim();
    if (!key) return;
    out[key] = decodeURIComponent(pair.slice(idx + 1).trim());
  });
  return out;
}

// Stateless signed session: HMAC-SHA256 over the payload, so sessions survive
// restarts and no session store is required.
function issueSession(username) {
  const payload = base64url(JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS }));
  const signature = crypto.createHmac('sha256', CONFIG.sessionSecret).update(payload).digest('base64url');
  return payload + '.' + signature;
}

function verifySession(token) {
  if (!token || typeof token !== 'string' || !CONFIG.sessionSecret) return null;

  const separator = token.lastIndexOf('.');
  if (separator < 1) return null;

  const payload = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  const expected = crypto.createHmac('sha256', CONFIG.sessionSecret).update(payload).digest('base64url');

  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || data.exp < Date.now()) return null;
    return data;
  } catch (e) {
    return null;
  }
}

function getSession(req) {
  return verifySession(parseCookies(req)[SESSION_COOKIE]);
}

function isSecureRequest(req) {
  return req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
}

function setSessionCookie(req, res, username) {
  const attributes = [
    `${SESSION_COOKIE}=${encodeURIComponent(issueSession(username))}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isSecureRequest(req)) attributes.push('Secure');
  res.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(req, res) {
  const attributes = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecureRequest(req)) attributes.push('Secure');
  res.setHeader('Set-Cookie', attributes.join('; '));
}

// Hash both sides so the comparison is constant time regardless of length.
function constantTimeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest();
  const right = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(left, right);
}

function authIsConfigured() {
  return Boolean(CONFIG.adminUsername && CONFIG.adminPassword && CONFIG.sessionSecret);
}

// Simple in-memory brute-force guard: 5 failures per IP, then a 15 minute lock.
const LOGIN_MAX_FAILURES = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const loginAttempts = new Map();

function loginLockRemaining(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry || !entry.lockedUntil) return 0;
  const remaining = entry.lockedUntil - Date.now();
  if (remaining <= 0) {
    loginAttempts.delete(ip);
    return 0;
  }
  return remaining;
}

function recordLoginFailure(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_FAILURES) entry.lockedUntil = Date.now() + LOGIN_LOCK_MS;
  loginAttempts.set(ip, entry);
}

function requireAuthApi(req, res, next) {
  if (!getSession(req)) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }
  next();
}

function requireAuthPage(req, res, next) {
  if (getSession(req)) return next();
  const target = encodeURIComponent(req.originalUrl || '/');
  res.redirect('/login.html?next=' + target);
}

// =====================
// REQUEST QUEUE SYSTEM
// =====================

class RequestQueue {
  constructor() {
    this.queue = [];
    this.processing = false;
    this.lastRequestTime = {};
  }

  async add(key, requestFn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ key, requestFn, resolve, reject });
      this.process();
    });
  }

  async process() {
    if (this.processing || this.queue.length === 0) return;

    this.processing = true;
    const { key, requestFn, resolve, reject } = this.queue.shift();

    try {
      // Add small delay between requests to same record
      const lastTime = this.lastRequestTime[key] || 0;
      const timeSince = Date.now() - lastTime;
      if (timeSince < 500) {
        await new Promise((r) => setTimeout(r, 500 - timeSince));
      }

      const result = await requestFn();
      this.lastRequestTime[key] = Date.now();
      resolve(result);
    } catch (error) {
      reject(error);
    } finally {
      this.processing = false;
      // Process next item
      setTimeout(() => this.process(), 100);
    }
  }
}

const requestQueue = new RequestQueue();

// =====================
// GOOGLE SCRIPT HELPER
// =====================

async function callGoogleScript(params, retries = 3) {
  if (!CONFIG.googleScriptUrl) {
    return { success: false, error: 'Server is not configured: GOOGLE_SCRIPT_URL is missing' };
  }

  const url = new URL(CONFIG.googleScriptUrl);
  Object.keys(params).forEach((key) => {
    if (params[key] !== undefined && params[key] !== null) {
      url.searchParams.append(key, params[key]);
    }
  });

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 30000);

      const response = await fetch(url.toString(), {
        signal: controller.signal
      });

      clearTimeout(timeout);

      const result = await response.json();

      if (result.success || result.data) {
        return result;
      }

      // If error, retry
      if (attempt < retries) {
        console.log(`Retry attempt ${attempt + 1} for:`, params.action);
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    } catch (error) {
      console.error(`Attempt ${attempt} failed:`, error.message);
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
      }
    }
  }

  return { success: false, error: 'Failed after retries' };
}

// Get base URL for QR
function getBaseUrl(req) {
  if (process.env.RENDER_EXTERNAL_URL) {
    return process.env.RENDER_EXTERNAL_URL;
  }
  const protocol = isSecureRequest(req) ? 'https' : 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${protocol}://${host}`;
}

// The admin password is no longer stored in the sheet, but older deployments
// still return it from getSettings: never forward it to a client.
function withoutSecrets(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const copy = { ...settings };
  delete copy.dashboard_password;
  delete copy.admin_password;
  return copy;
}

// =====================
// AUTH ROUTES
// =====================

app.post('/api/auth/login', (req, res) => {
  if (!authIsConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Login is not configured on the server (ADMIN_USERNAME, ADMIN_PASSWORD, SESSION_SECRET).'
    });
  }

  const ip = req.ip || 'unknown';
  const locked = loginLockRemaining(ip);
  if (locked > 0) {
    return res.status(429).json({
      success: false,
      error: `Too many failed attempts. Try again in ${Math.ceil(locked / 60000)} minute(s).`
    });
  }

  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ success: false, error: 'Username and password are required' });
  }

  const usernameOk = constantTimeEqual(username, CONFIG.adminUsername);
  const passwordOk = constantTimeEqual(password, CONFIG.adminPassword);

  if (!usernameOk || !passwordOk) {
    recordLoginFailure(ip);
    console.warn('Failed admin login from', ip);
    return res.status(401).json({ success: false, error: 'Invalid username or password' });
  }

  loginAttempts.delete(ip);
  setSessionCookie(req, res, CONFIG.adminUsername);
  res.json({ success: true, data: { username: CONFIG.adminUsername } });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ success: true });
});

app.get('/api/auth/session', (req, res) => {
  const session = getSession(req);
  res.json({ success: true, data: { authenticated: Boolean(session), username: session ? session.u : null } });
});

// =====================
// PUBLIC CONFIG (registration form only)
// =====================

// The public form needs event names and programme lists, nothing else.
// Cached briefly so 200 phones loading the form don't hammer Apps Script.
let publicConfigCache = { data: null, expiresAt: 0 };
const PUBLIC_CONFIG_TTL_MS = 60 * 1000;

app.get('/api/public-config', async (req, res) => {
  if (publicConfigCache.data && publicConfigCache.expiresAt > Date.now()) {
    return res.json({ success: true, data: publicConfigCache.data });
  }

  const result = await callGoogleScript({ action: 'getSettings' });
  if (!result.success) {
    return res.status(503).json({ success: false, error: result.error || 'Settings unavailable' });
  }

  const settings = withoutSecrets(result.data) || {};
  const data = {
    event_name_science: settings.event_name_science || '',
    event_name_business: settings.event_name_business || '',
    programmes_science: settings.programmes_science || '',
    programmes_business: settings.programmes_business || ''
  };

  publicConfigCache = { data, expiresAt: Date.now() + PUBLIC_CONFIG_TTL_MS };
  res.json({ success: true, data });
});

// =====================
// PAGE ROUTES
// =====================

// The dashboard and admin panel require a signed-in session. This runs before
// the static handler so the HTML files cannot be fetched directly.
app.get(['/', '/index.html', '/admin', '/admin.html'], requireAuthPage, (req, res) => {
  const file = req.path === '/admin' || req.path === '/admin.html' ? 'admin.html' : 'index.html';
  res.sendFile(path.join(__dirname, 'public', file));
});

app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'register.html')));

// Static assets and the public pages. index:false stops express.static from
// serving index.html at "/" and bypassing the auth check above.
app.use(
  express.static(path.join(__dirname, 'public'), {
    index: false,
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    }
  })
);

// =====================
// API ROUTES
// =====================

// Get all registrations (admin only: this is the personal data)
app.get('/api/registrations', requireAuthApi, async (req, res) => {
  const category = req.query.category;
  const result = await callGoogleScript({ action: 'getAll', category });
  res.json(result);
});

// Create registration (public: this is the sign-up form)
app.post('/api/registrations', async (req, res) => {
  const { student_name, phone_number, programme, category } = req.body;

  if (!student_name || !phone_number || !programme) {
    return res.status(400).json({ success: false, error: 'All fields required' });
  }

  const result = await requestQueue.add('create', () =>
    callGoogleScript({
      action: 'add',
      student_name,
      phone_number,
      programme,
      category: category || 'science'
    })
  );

  if (result.success && result.data) {
    io.emit('new-registration', result.data);
  }

  res.json(result);
});

// Update status
app.patch('/api/registrations/:id/status', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;

  const result = await requestQueue.add(`status_${id}`, () =>
    callGoogleScript({
      action: 'updateStatus',
      id,
      status
    })
  );

  if (result.success && result.data) {
    io.emit('registration-updated', result.data);
  }

  res.json(result);
});

// Update remark - WITH CONFLICT DETECTION
app.patch('/api/registrations/:id/remark', requireAuthApi, async (req, res) => {
  const { id } = req.params;
  const { remark, expectedVersion, appendMode } = req.body;

  const result = await requestQueue.add(`remark_${id}`, () =>
    callGoogleScript({
      action: 'updateRemark',
      id,
      remark: remark || '',
      expectedVersion: expectedVersion || '',
      appendMode: appendMode ? 'true' : 'false'
    })
  );

  if (result.success && result.data) {
    io.emit('registration-updated', result.data);
  }

  res.json(result);
});

// Delete registration
app.delete('/api/registrations/:id', requireAuthApi, async (req, res) => {
  const { id } = req.params;

  const result = await requestQueue.add(`delete_${id}`, () =>
    callGoogleScript({
      action: 'delete',
      id
    })
  );

  if (result.success) {
    io.emit('registration-deleted', { id });
  }

  res.json(result);
});

// Get settings
app.get('/api/settings', requireAuthApi, async (req, res) => {
  const result = await callGoogleScript({ action: 'getSettings' });
  if (result.success && result.data) {
    return res.json({ ...result, data: withoutSecrets(result.data) });
  }
  res.json(result);
});

// Update settings
app.post('/api/settings', requireAuthApi, async (req, res) => {
  const { key, value } = req.body;

  if (!key) {
    return res.status(400).json({ success: false, error: 'Setting key is required' });
  }

  // Admin credentials now live in environment variables, not the sheet.
  if (key === 'dashboard_password' || key === 'admin_password') {
    return res.status(400).json({
      success: false,
      error: 'The admin password is configured through environment variables (ADMIN_PASSWORD), not here.'
    });
  }

  const result = await requestQueue.add('settings', () =>
    callGoogleScript({
      action: 'saveSettings',
      key,
      value: typeof value === 'object' ? JSON.stringify(value) : value
    })
  );

  if (result.success) {
    io.emit('settings-updated', { key, value });
    publicConfigCache = { data: null, expiresAt: 0 };
  }

  res.json(result);
});

// Clear registrations
app.post('/api/admin/clear', requireAuthApi, async (req, res) => {
  const { category } = req.body;

  const result = await requestQueue.add('clear', () =>
    callGoogleScript({
      action: 'clear',
      category
    })
  );

  if (result.success) {
    io.emit('registrations-cleared', { category });
  }

  res.json(result);
});

// Export CSV
app.get('/api/admin/export/csv', requireAuthApi, async (req, res) => {
  const category = req.query.category;
  const result = await callGoogleScript({ action: 'getAll', category });

  if (!result.success) {
    return res.status(500).json(result);
  }

  const data = result.data;
  const settingsResult = await callGoogleScript({ action: 'getSettings' });

  let eventName = 'event';
  if (category === 'science') {
    eventName = settingsResult.data?.event_name_science || 'Science';
  } else if (category === 'business') {
    eventName = settingsResult.data?.event_name_business || 'Business';
  }

  const date = new Date().toISOString().split('T')[0];
  const filename = `${eventName.replace(/[^a-z0-9]/gi, '_')}_${date}.csv`;

  const headers = ['#', 'Timestamp', 'Name', 'Phone', 'Programme', 'Category', 'Status', 'Remark', 'Time In'];
  const rows = [headers.join(',')];

  data.forEach((r, i) => {
    rows.push([
      i + 1,
      `"${r.timestamp}"`,
      `"${r.student_name}"`,
      `"${r.phone_number}"`,
      `"${r.programme}"`,
      r.category,
      r.status,
      `"${(r.remark || '').replace(/"/g, '""')}"`,
      `"${r.time_in || ''}"`
    ].join(','));
  });

  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.send('\ufeff' + rows.join('\n')); // BOM for Excel compatibility
});

// QR Code
app.get('/api/qrcode', requireAuthApi, async (req, res) => {
  try {
    const category = req.query.category || 'science';
    const baseUrl = getBaseUrl(req);
    const regUrl = `${baseUrl}/register.html?category=${category}`;

    const qrCode = await QRCode.toDataURL(regUrl, {
      width: 300,
      margin: 2,
      color: { dark: '#000', light: '#fff' }
    });

    res.json({ success: true, data: { qrCode, url: regUrl, category } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =====================
// SOCKET.IO
// =====================

// Live data is personal data: only authenticated clients may subscribe.
io.use((socket, next) => {
  if (getSession(socket.request)) return next();
  next(new Error('unauthorized'));
});

io.on('connection', (socket) => {
  console.log(`✅ Client connected: ${socket.id}`);

  // Heartbeat to keep connection alive
  const heartbeat = setInterval(() => {
    socket.emit('heartbeat', { time: Date.now() });
  }, 20000);

  socket.on('heartbeat-response', () => {
    // Client is alive
  });

  socket.on('disconnect', () => {
    console.log(`❌ Client disconnected: ${socket.id}`);
    clearInterval(heartbeat);
  });
});

// =====================
// ERROR HANDLING
// =====================

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Invalid JSON body' });
  }
  console.error('Unhandled error:', err && err.message);
  res.status(500).json({ success: false, error: 'Internal server error' });
});

// =====================
// START SERVER
// =====================

httpServer.listen(PORT, '0.0.0.0', () => {
  reportConfig();
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════╗');
  console.log('║   🎉 Event Registration System v5                         ║');
  console.log('║   Authenticated dashboard, environment-based secrets      ║');
  console.log('╠═══════════════════════════════════════════════════════════╣');
  console.log(`║   Port: ${PORT}                                              ║`);
  console.log('╚═══════════════════════════════════════════════════════════╝');
  console.log('');
});
