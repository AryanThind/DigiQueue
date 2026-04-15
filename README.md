# ⚡ DigiQueue — MVP

Digital queue management for bars, restaurants & events. No more waiting in line.

---

## 🚀 Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Start the server
node server.js

# 3. Open in browser
open http://localhost:3000
```

For development with auto-reload:
```bash
npm run dev
```

---

## 📱 Using the App

### As a Customer
1. Open `http://localhost:3000` on any device (desktop, tablet, phone)
2. Click **Sign In** → enter your name, email → select "Customer"
3. Go to **Venues** → tap a venue → **Join Queue**
4. Choose **Solo** or **Group** check-in
5. Watch your position in real-time on **My Queue**
6. When it's your turn, you'll get a notification (⚡ yellow card flashes)
7. Head to the venue within the window time

### As a Business Owner
1. Click **Sign In** → select "Business" account type
2. Go to **Business** tab
3. Create a venue or use the demo ones (you must re-register the demo venues with your account)
4. Toggle your venue **Open** to start accepting the queue
5. Use **Call Next** to manually trigger the next person
6. Mark guests as **Arrived** (✓) or **No-show** (✗)

---

## 🏗 Architecture

```
digqueue/
├── server.js          ← Node.js + Express + Socket.io backend
├── public/
│   └── index.html     ← Full React-like SPA (vanilla JS)
└── package.json
```

**Tech stack:**
- **Backend**: Node.js, Express, Socket.io
- **Frontend**: Vanilla JS SPA (no build step needed), Google Fonts
- **Real-time**: WebSocket via Socket.io (live queue updates)
- **Storage**: In-memory (MVP — swap for MongoDB/PostgreSQL for production)

---

## 🎯 Key Features

### Queue Logic
| Rule | Solo | Group |
|------|------|-------|
| Max pushbacks before removal | 10 | 5 |
| Arrival window | Set per venue (default 10 min) | Same |
| Miss slot → pushed back by | 1 person | 1 person |
| On arrival | Full entry admitted | Only present members admitted |

### Anti-cutting Protection
- Position is locked to **check-in timestamp** — you can't cut
- Groups can only reserve spots for **present** members at arrival time
- Absent group members are kicked out and must re-queue

### Real-time Updates
- All queue changes broadcast instantly via WebSocket
- Business dashboard live-updates without refresh
- My Queue screen reflects position changes instantly

---

## 🔌 API Reference

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/venues` | List all venues |
| GET | `/api/venues/:id` | Get venue + queue |
| POST | `/api/venues` | Create venue |
| PATCH | `/api/venues/:id/status` | Open/close venue |
| POST | `/api/users/register` | Register/login user |
| GET | `/api/users/:id/queue` | User's active entries |
| POST | `/api/queue/checkin` | Solo check-in |
| POST | `/api/queue/checkin-group` | Group check-in |
| POST | `/api/queue/:id/arrived` | Mark arrived (admits group) |
| POST | `/api/queue/:id/noshow` | Manual no-show |
| DELETE | `/api/queue/:id` | Leave queue |

---

## 📲 iOS / Mobile

The app is a **Progressive Web App (PWA)**-ready HTML page:
- Fully responsive, touch-optimized
- `apple-mobile-web-app-capable` meta tags set
- Bottom navigation bar for thumb reach
- Add to Home Screen works on iOS Safari

To access from a phone on the same network:
```
http://<your-computer-ip>:3000
```
Find your IP: `ifconfig | grep 'inet '` (Mac) or `ipconfig` (Windows)

---

## 🔮 Production Roadmap

- [ ] PostgreSQL / MongoDB persistent storage
- [ ] SMS / push notifications (Twilio / APNS)
- [ ] QR code scanning for venue check-in confirmation
- [ ] Admin analytics dashboard (wait times, turnover, peak hours)
- [ ] Stripe integration for premium queue reservations
- [ ] Native React Native mobile app
- [ ] Multi-venue business accounts with sub-admins
