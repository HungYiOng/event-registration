# Event Registration System

A lightweight, self-hosted registration and check-in system for live events. Attendees register from a phone via a QR code; staff sign in to watch a live dashboard that updates in real time as people register, check in, or get annotated — with no database to manage, because the data lives in a Google Sheet.

Built for a two-track university event (Science / Business), sized for ~100–500 attendees on a shared phone hotspot or campus Wi-Fi.

**Live demo:** [event-registration-bw5p.onrender.com](https://event-registration-bw5p.onrender.com/register.html?category=science)

<img src="docs/screenshots/register.png" width="330" alt="Public registration form on a phone"> <img src="docs/screenshots/login.png" width="330" alt="Staff sign-in page">

---

## The problem it solves

Paper sign-in sheets create three problems on event day: a queue at the door, illegible handwriting, and results that nobody can read until the next day. Commercial tools need a per-event budget and an internet connection the venue often does not have.

This system keeps the sign-in flow identical (scan, type name, done) but makes the data live: the dashboard shows who is waiting, how long they have waited, and lets staff update status from any phone.

## Features

**For attendees** — no account needed
- Mobile-first registration form reachable by scanning a QR code
- Required-field validation before submission (duplicate phone numbers are not blocked yet)

**For staff** — behind a username and password
- Live dashboard via WebSocket — new registrations appear without refreshing
- Status workflow (waiting → serving → done) with colour coding and sort priority
- **Long-wait alerts**: rows waiting past a threshold (13 min) are highlighted and announced
- Per-attendee remarks with **conflict detection**, so two staff phones editing the same record cannot silently overwrite each other
- Live stats: totals, in-progress, completed, longest current wait
- Filter by status, switch between event tracks (Science / Business)
- CSV export (Excel-safe UTF-8 BOM) and a printable QR code per track
- **Offline mode**: if the venue Wi-Fi drops, status changes are queued locally and synced when the connection returns

## How it works

```
   Attendee phone                  Staff phone / laptop
   ───────────────                 ────────────────────
   register.html (public)          login.html → index.html / admin.html
   register.js                     dashboard.js, admin.js
          │                                │  (session cookie)
          └──────────┐          ┌──────────┘
                     ▼          ▼
          ┌───────────────────────────────┐
          │  Node.js + Express (server.js)│
          │  • auth + session cookie      │
          │  • REST API                   │
          │  • Socket.IO fan-out          │
          │  • request queue + retries    │
          └───────────────┬───────────────┘
                          │ HTTPS
                          ▼
          ┌───────────────────────────────┐
          │  Google Apps Script Web App   │  (deployed separately)
          └───────────────┬───────────────┘
                          ▼
                    Google Sheets
```

Four deliberate choices behind that shape:

1. **The browser never talks to Google directly.** Apps Script endpoints are slow (~1–3 s) and rate-limited, so Express acts as a buffer: a per-record request queue serialises writes, retries with backoff, and enforces a 30 s timeout. Clients get a fast response and Socket.IO pushes the confirmed state to everyone else.
2. **Sheets as the database.** Zero setup, free, and the organiser can open the spreadsheet mid-event — a real requirement for non-technical staff. Writes go through one queue so concurrent edits don't corrupt a row.
3. **Remarks are versioned.** Every write carries the version it was based on; a mismatch returns a conflict instead of a lost update, and the UI surfaces it.
4. **Authorisation lives on the server.** The dashboard shows names and phone numbers, so the pages *and* the APIs behind them require a signed session — hiding the page in the browser would not have been enough.

## Authentication

- Staff sign in at `/login.html` with a **username and password**.
- Credentials are compared on the server against `ADMIN_USERNAME` / `ADMIN_PASSWORD`, in constant time.
- A successful login sets a **signed, `HttpOnly`, `SameSite=Lax` cookie** (HMAC-SHA256 with `SESSION_SECRET`, 12 h by default). No session store is needed and sessions survive restarts.
- Protected: `/`, `/index.html`, `/admin`, every endpoint that touches attendee data, and the Socket.IO handshake.
- Public on purpose: `/register.html`, `/api/public-config` (event names and programme lists only) and `POST /api/registrations` — the sign-up form itself.
- Five failed logins from one IP lock that IP out for 15 minutes.

To verify by hand: open `/`, `/api/registrations` or `/admin` in a private window — you are redirected to the login page, or get `401`.

## Getting started

**Prerequisites:** Node.js 18+, and a Google Sheet exposed through a Google Apps Script Web App that implements the actions in the API table below.

```bash
git clone https://github.com/HungYiOng/event-registration.git
cd event-registration
npm install
cp .env.example .env      # then fill it in
npm start
```

The server starts on port `3000` (override with `PORT`).

### Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `GOOGLE_SCRIPT_URL` | yes | Apps Script Web App deployment URL (the spreadsheet backend) |
| `ADMIN_USERNAME` | yes | Staff login username |
| `ADMIN_PASSWORD` | yes | Staff login password |
| `SESSION_SECRET` | yes | Random string (32+ chars) used to sign session cookies |
| `SESSION_TTL_HOURS` | no | Session lifetime, default `12` |
| `CORS_ORIGIN` | no | Comma-separated allowed origins; omit for same-origin only |

Generate a session secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Nothing sensitive is committed: `.env` is gitignored, and `.env.example` holds placeholders. On Render, set the same variables under **Environment**.

### Pages

| Route | Access | Purpose |
|---|---|---|
| `/register.html?category=science` | public | Registration form (what the QR code points to) |
| `/login.html` | public | Staff sign in |
| `/` | staff | Live dashboard (`?category=science` / `business`) |
| `/admin` | staff | Track settings, QR code, CSV export |

Deployment on Render works out of the box: the server reads `RENDER_EXTERNAL_URL` to build correct QR links behind the proxy.

## API

**Public**

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/registrations` | Create a registration |
| `GET` | `/api/public-config` | Event names and programme lists for the form |

**Staff only** (session cookie required)

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/auth/login` | Exchange username + password for a session cookie |
| `POST` | `/api/auth/logout` | Clear the session cookie |
| `GET` | `/api/auth/session` | Current session state |
| `GET` | `/api/registrations?category=` | List registrations for a track |
| `PATCH` | `/api/registrations/:id/status` | Update check-in status |
| `PATCH` | `/api/registrations/:id/remark` | Update remark (`expectedVersion` for conflict detection) |
| `DELETE` | `/api/registrations/:id` | Delete a registration |
| `GET` | `/api/settings` | Read event settings (the password key is stripped) |
| `POST` | `/api/settings` | Save a setting |
| `POST` | `/api/admin/clear` | Clear all registrations for a track |
| `GET` | `/api/admin/export/csv?category=` | Download CSV |
| `GET` | `/api/qrcode?category=` | Generate QR code for the registration link |

**Socket.IO events:** `new-registration`, `registration-updated`, `registration-deleted`, `registrations-cleared`, `settings-updated`, `heartbeat`. The handshake is rejected unless the request carries a valid session cookie.

## Project structure

```
├── server.js                 Express + Socket.IO server, auth, request queue, CSV/QR
├── package.json
├── .env.example              Required environment variables
├── docs/screenshots/
└── public/
    ├── index.html            Live dashboard (staff only)
    ├── register.html         Public registration form
    ├── admin.html            Settings, QR code, export (staff only)
    ├── login.html            Sign in page
    ├── css/styles.css
    └── js/
        ├── auth.js           Sends expired sessions back to the login page
        ├── login.js          Sign in form
        ├── dashboard.js      Dashboard: rendering, offline queue, long-wait alerts
        ├── register.js       Form validation and submission
        └── admin.js          Settings, records, export
```

## Known limitations

- **The Apps Script backend is not in this repo.** The system depends on an external Web App; only the Node/Express side is version-controlled here. That half is where the sheet schema and versioning live.
- **No automated tests in the repo.** The request queue, conflict detection, CSV escaping and auth flow are the parts that most deserve them. (The auth flow was verified against a stubbed backend before release, but nothing automated ships with the code.)
- **`dashboard.js` is a single ~1,000-line file.** It has clear internal sections but should be split into modules.
- **Single staff account.** There is one shared username/password, no per-user accounts or audit trail.
- **A leaked credential stays leaked.** Earlier commits in this repo's history contain a deployment URL and a password. Environment variables protect new deployments; the old values must be rotated, not just moved.

## Roadmap

- [x] Move secrets to environment variables
- [x] Server-side authentication with signed sessions
- [x] Restrict CORS to the deployment origin
- [ ] Split `dashboard.js` into rendering / API / offline modules
- [ ] Tests for the request queue, conflict detection, CSV export and auth
- [ ] Per-user accounts and an audit log

## License

MIT — see [LICENSE](LICENSE).
