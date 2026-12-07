# Event Registration System

A lightweight, self-hosted registration and check-in system for live events. Attendees register from a phone via a QR code; organisers watch a live dashboard that updates in real time as people register, check in, or get annotated — with no database to manage, because the data lives in a Google Sheet.

Built for a two-track university event (Science / Business), sized for ~100–500 attendees on a shared phone hotspot or campus Wi-Fi.

<!--
  SCREENSHOTS — drop images into docs/screenshots/ and uncomment the block below.
  Suggested shots: registration form (mobile), live dashboard, QR + admin view.
-->

<!--
| Registration (mobile) | Live dashboard |
|---|---|
| ![Registration form](docs/screenshots/register.png) | ![Dashboard](docs/screenshots/dashboard.png) |
-->

---

## The problem it solves

Paper sign-in sheets create three problems on event day: a queue at the door, illegible handwriting, and results that nobody can read until the next day. Commercial tools need a per-event budget and an internet connection the venue often does not have.

This system keeps the sign-in flow identical (scan, type name, done) but makes the data live: the dashboard shows who is waiting, how long they have waited, and lets staff update status from any phone.

## Features

**For attendees**
- Mobile-first registration form reachable by scanning a QR code — no app, no account
- Duplicate and empty-field validation before submission

**For organisers**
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
   Phone (attendee)                Staff phone / laptop
   ────────────────                ────────────────────
   register.html                   index.html (dashboard)
   register.js                     dashboard.js
          │                                │
          └──────────┐          ┌──────────┘
                     ▼          ▼
          ┌───────────────────────────────┐
          │  Node.js + Express (server.js)│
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

Three deliberate choices behind that shape:

1. **The browser never talks to Google directly.** Apps Script endpoints are slow (~1–3 s) and rate-limited, so Express acts as a buffer: a per-record request queue serialises writes, retries with backoff, and enforces a 30 s timeout. Clients get a fast response and Socket.IO pushes the confirmed state to everyone else.
2. **Sheets as the database.** Zero setup, free, and the organiser can open the spreadsheet mid-event — a real requirement for non-technical staff. Writes go through one queue so concurrent edits don't corrupt a row.
3. **Remarks are versioned.** Every write carries the version it was based on; a mismatch returns a conflict instead of a lost update, and the UI surfaces it.

## Getting started

**Prerequisites:** Node.js 18+, and a Google Sheet exposed through a Google Apps Script Web App that implements the actions in the API table below.

```bash
git clone https://github.com/HungYiOng/event-registration.git
cd event-registration
npm install
npm start
```

The server starts on port `3000` (override with the `PORT` environment variable).

Set your Apps Script deployment URL in `server.js`:

```js
const GOOGLE_SCRIPT_URL = 'https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec';
```

> Secrets currently live in source. Moving them to environment variables is the next item on the roadmap below.

### Pages

| Route | Purpose |
|---|---|
| `/` | Live dashboard (Science / Business track selected via `?category=`) |
| `/register?category=science` | Public registration form (what the QR code points to) |
| `/admin` | Track settings, QR code, CSV export |

Deployment on Render works out of the box: the server reads `RENDER_EXTERNAL_URL` to build correct QR links behind the proxy.

## API

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/registrations?category=` | List registrations for a track |
| `POST` | `/api/registrations` | Create a registration |
| `PATCH` | `/api/registrations/:id/status` | Update check-in status |
| `PATCH` | `/api/registrations/:id/remark` | Update remark (accepts `expectedVersion` for conflict detection) |
| `DELETE` | `/api/registrations/:id` | Delete a registration |
| `GET` | `/api/settings` | Read event settings (names, statuses, password) |
| `POST` | `/api/settings` | Save a setting |
| `POST` | `/api/admin/clear` | Clear all registrations for a track |
| `GET` | `/api/admin/export/csv?category=` | Download CSV |
| `GET` | `/api/qrcode?category=` | Generate QR code for the registration link |

**Socket.IO events:** `new-registration`, `registration-updated`, `registration-deleted`, `registrations-cleared`, `settings-updated`, `heartbeat`.

## Project structure

```
├── server.js              Express + Socket.IO server, request queue, CSV/QR generation
├── package.json
└── public/
    ├── index.html         Live dashboard
    ├── register.html      Public registration form
    ├── admin.html         Settings, QR code, export
    ├── css/styles.css
    └── js/
        ├── dashboard.js   Dashboard logic: rendering, offline queue, long-wait alerts
        ├── register.js    Form validation and submission
        └── admin.js       Settings and admin actions
```

## Known limitations

Being explicit about these, because they matter if you want to run this beyond a single trusted event:

- **Authentication is client-side only.** The admin password is checked in `admin.js` and there is no server-side session or token. A determined visitor can bypass it. Appropriate for a staff-only event network; not for a public deployment.
- **No API authorisation.** Any client that can reach the server can call the mutating endpoints, including `POST /api/admin/clear`.
- **The Apps Script backend is not in this repo.** The system depends on an external Web App; only the client side is version-controlled here.
- **No automated tests.** The queue, conflict detection, and CSV escaping are the parts that most deserve them.
- **`dashboard.js` is a single ~1,000-line file.** It has clear internal sections but should be split into modules.

## Roadmap

- [ ] Move secrets (`GOOGLE_SCRIPT_URL`, admin password) to environment variables
- [ ] Server-side authentication with signed sessions; protect mutating endpoints
- [ ] Restrict CORS to the deployment origin
- [ ] Split `dashboard.js` into rendering / API / offline modules
- [ ] Tests for the request queue, conflict detection, and CSV export

## License

MIT — see [LICENSE](LICENSE).
