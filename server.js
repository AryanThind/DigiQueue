const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────────
//  IN-MEMORY DATA STORE
// ─────────────────────────────────────────────

// venues: { [venueId]: Venue }
const venues = {};

// users: { [userId]: User }
const users = {};

// queueEntries: { [entryId]: QueueEntry }
// A QueueEntry represents one "slot" in a venue queue
// It can be solo or a group lead

/*
  Venue {
    id, name, type, description, capacity,
    isOpen: bool,
    openTime: ISO string | null,
    ownerId: userId,
    currentPosition: number (next person to walk in),
    queue: [entryId, ...] ordered by check-in time
  }

  User {
    id, name, email, role: 'user'|'business',
    socketId: string | null
  }

  QueueEntry {
    id,
    venueId,
    type: 'solo' | 'group',
    leadUserId,
    members: [{ userId, name, checkedIn: bool, arrivedAtVenue: bool }],
    position: number (1-based),
    status: 'waiting' | 'called' | 'arrived' | 'noshow' | 'removed',
    checkInTime: ISO,
    callTime: ISO | null,
    pushbacks: number,          // times pushed back
    maxPushbacks: number,       // 10 solo, 5 group
    windowMinutes: number,      // minutes to arrive after being called
  }
*/

// ─────────────────────────────────────────────
//  HELPERS
// ─────────────────────────────────────────────

function broadcastVenueUpdate(venueId) {
  const venue = venues[venueId];
  if (!venue) return;
  const payload = buildVenuePayload(venueId);
  io.to(`venue:${venueId}`).emit('venue_update', payload);
}

function buildVenuePayload(venueId) {
  const venue = venues[venueId];
  if (!venue) return null;
  const queue = venue.queue
    .map((eid, idx) => {
      const e = queueEntries[eid];
      if (!e) return null;
      return {
        ...e,
        position: idx + 1,
        memberNames: e.members.map(m => m.name)
      };
    })
    .filter(Boolean);
  return { ...venue, queue };
}

// Recalculate positions after any mutation
function reindexQueue(venueId) {
  const venue = venues[venueId];
  if (!venue) return;
  venue.queue.forEach((eid, idx) => {
    if (queueEntries[eid]) {
      queueEntries[eid].position = idx + 1;
    }
  });
}

// Called when a person/group is "called up" (it's their turn)
function callEntry(entryId) {
  const entry = queueEntries[entryId];
  if (!entry) return;
  entry.status = 'called';
  entry.callTime = new Date().toISOString();

  // Notify the lead user
  const lead = users[entry.leadUserId];
  if (lead && lead.socketId) {
    io.to(lead.socketId).emit('your_turn', {
      entryId,
      venueId: entry.venueId,
      venueName: venues[entry.venueId]?.name,
      windowMinutes: entry.windowMinutes,
      message: `It's your turn! Please arrive at ${venues[entry.venueId]?.name} within ${entry.windowMinutes} minutes.`
    });
  }

  // Schedule no-show check
  setTimeout(() => checkNoShow(entryId), entry.windowMinutes * 60 * 1000);
}

function checkNoShow(entryId) {
  const entry = queueEntries[entryId];
  if (!entry || entry.status !== 'called') return;

  // They didn't arrive — push back or remove
  entry.pushbacks += 1;
  const venue = venues[entry.venueId];
  if (!venue) return;

  if (entry.pushbacks > entry.maxPushbacks) {
    // Remove from queue
    removeFromQueue(entry.venueId, entryId, 'removed');
    const lead = users[entry.leadUserId];
    if (lead && lead.socketId) {
      io.to(lead.socketId).emit('removed_from_queue', {
        entryId,
        reason: 'Exceeded maximum pushbacks. You have been removed from the queue.'
      });
    }
  } else {
    // Push back by N spots
    const pushSpots = entry.type === 'group' ? 1 : 1; // push 1 at a time, called again after
    const currentIdx = venue.queue.indexOf(entryId);
    if (currentIdx === -1) return;

    venue.queue.splice(currentIdx, 1);

    // Find new insertion point (push back pushSpots people)
    const newIdx = Math.min(currentIdx + pushSpots, venue.queue.length);
    venue.queue.splice(newIdx, 0, entryId);
    reindexQueue(entry.venueId);
    entry.status = 'waiting';

    const lead = users[entry.leadUserId];
    if (lead && lead.socketId) {
      io.to(lead.socketId).emit('pushed_back', {
        entryId,
        newPosition: entry.position,
        pushbacksRemaining: entry.maxPushbacks - entry.pushbacks,
        message: `You missed your slot. You've been pushed back to position ${entry.position}. ${entry.maxPushbacks - entry.pushbacks} chances remaining.`
      });
    }

    broadcastVenueUpdate(entry.venueId);

    // If they're now at front, call them again
    if (venue.queue[0] === entryId && venue.isOpen) {
      callEntry(entryId);
    }
  }
}

function removeFromQueue(venueId, entryId, status = 'removed') {
  const venue = venues[venueId];
  if (!venue) return;
  venue.queue = venue.queue.filter(id => id !== entryId);
  if (queueEntries[entryId]) {
    queueEntries[entryId].status = status;
  }
  reindexQueue(venueId);
  broadcastVenueUpdate(venueId);
}

// When a venue opens or processes queue, call the first person
function processNextInQueue(venueId) {
  const venue = venues[venueId];
  if (!venue || !venue.isOpen) return;

  const nextId = venue.queue.find(eid => {
    const e = queueEntries[eid];
    return e && e.status === 'waiting';
  });

  if (nextId) {
    callEntry(nextId);
    broadcastVenueUpdate(venueId);
  }
}

// ─────────────────────────────────────────────
//  IN-MEMORY QUEUE ENTRIES STORE
// ─────────────────────────────────────────────
const queueEntries = {};

// ─────────────────────────────────────────────
//  SEED DEMO DATA
// ─────────────────────────────────────────────
function seedDemoData() {
  // Business owner
  const bizId = 'biz_demo_01';
  users[bizId] = {
    id: bizId,
    name: 'The Blue Fin Bar',
    email: 'owner@bluefin.com',
    role: 'business',
    socketId: null
  };

  // Venues
  const v1 = uuidv4();
  venues[v1] = {
    id: v1,
    name: 'The Blue Fin Bar',
    type: 'bar',
    description: 'Upscale cocktail bar with live music every Friday',
    capacity: 80,
    isOpen: false,
    openTime: null,
    ownerId: bizId,
    currentPosition: 1,
    queue: [],
    windowMinutes: 5,
    address: '123 Harbor St, San Francisco, CA'
  };

  const v2 = uuidv4();
  venues[v2] = {
    id: v2,
    name: 'Rosé Garden Restaurant',
    type: 'restaurant',
    description: 'Farm-to-table dining with seasonal menus',
    capacity: 60,
    isOpen: false,
    openTime: null,
    ownerId: bizId,
    currentPosition: 1,
    queue: [],
    windowMinutes: 7,
    address: '456 Vineyard Ave, Napa, CA'
  };

  const v3 = uuidv4();
  venues[v3] = {
    id: v3,
    name: 'VOLT Nightclub',
    type: 'event',
    description: 'Premium nightclub with international DJs',
    capacity: 300,
    isOpen: false,
    openTime: null,
    ownerId: bizId,
    currentPosition: 1,
    queue: [],
    windowMinutes: 10,
    address: '789 Electric Blvd, Miami, FL'
  };

  console.log('✅ Demo venues seeded:', Object.keys(venues).length, 'venues');
}

seedDemoData();

// ─────────────────────────────────────────────
//  REST API
// ─────────────────────────────────────────────

// GET all venues
app.get('/api/venues', (req, res) => {
  const list = Object.values(venues).map(v => buildVenuePayload(v.id));
  res.json(list);
});

// GET single venue
app.get('/api/venues/:id', (req, res) => {
  const v = buildVenuePayload(req.params.id);
  if (!v) return res.status(404).json({ error: 'Venue not found' });
  res.json(v);
});

// POST create venue (business owner)
app.post('/api/venues', (req, res) => {
  const { name, type, description, capacity, ownerId, windowMinutes, address } = req.body;
  if (!name || !ownerId) return res.status(400).json({ error: 'name and ownerId required' });

  const id = uuidv4();
  venues[id] = {
    id,
    name,
    type: type || 'bar',
    description: description || '',
    capacity: capacity || 100,
    isOpen: false,
    openTime: null,
    ownerId,
    currentPosition: 1,
    queue: [],
    windowMinutes: windowMinutes || 10,
    address: address || ''
  };

  res.json(buildVenuePayload(id));
  broadcastVenueUpdate(id);
});

// PATCH open/close venue (business owner)
app.patch('/api/venues/:id/status', (req, res) => {
  const venue = venues[req.params.id];
  if (!venue) return res.status(404).json({ error: 'Venue not found' });

  const { isOpen } = req.body;
  venue.isOpen = isOpen;
  venue.openTime = isOpen ? new Date().toISOString() : null;

  if (isOpen) {
    // Call first person in queue when venue opens
    processNextInQueue(venue.id);
  }

  broadcastVenueUpdate(venue.id);
  res.json(buildVenuePayload(venue.id));
});

// POST register user
app.post('/api/users/register', (req, res) => {
  const { name, email, role } = req.body;
  if (!name || !email) return res.status(400).json({ error: 'name and email required' });

  // Check if user already exists
  const existing = Object.values(users).find(u => u.email === email);
  if (existing) return res.json(existing);

  const id = uuidv4();
  users[id] = {
    id,
    name,
    email,
    role: role || 'user',
    socketId: null
  };

  res.json(users[id]);
});

// POST check in solo
app.post('/api/queue/checkin', (req, res) => {
  const { venueId, userId } = req.body;
  if (!venueId || !userId) return res.status(400).json({ error: 'venueId and userId required' });

  const venue = venues[venueId];
  if (!venue) return res.status(404).json({ error: 'Venue not found' });

  const user = users[userId];
  if (!user) return res.status(404).json({ error: 'User not found' });

  // Check if already in queue
  const alreadyIn = venue.queue.some(eid => {
    const e = queueEntries[eid];
    return e && e.members.some(m => m.userId === userId) && ['waiting', 'called'].includes(e.status);
  });
  if (alreadyIn) return res.status(400).json({ error: 'Already in queue for this venue' });

  const entryId = uuidv4();
  const entry = {
    id: entryId,
    venueId,
    type: 'solo',
    leadUserId: userId,
    members: [{ userId, name: user.name, checkedIn: true, arrivedAtVenue: false }],
    position: venue.queue.length + 1,
    status: 'waiting',
    checkInTime: new Date().toISOString(),
    callTime: null,
    pushbacks: 0,
    maxPushbacks: 10,
    windowMinutes: venue.windowMinutes || 10
  };

  queueEntries[entryId] = entry;
  venue.queue.push(entryId);
  reindexQueue(venueId);

  broadcastVenueUpdate(venueId);

  // If venue is open and this is first in queue, call them
  if (venue.isOpen && venue.queue.length === 1) {
    callEntry(entryId);
  }

  res.json({ entry: { ...entry, position: venue.queue.indexOf(entryId) + 1 } });
});

// POST group check in
app.post('/api/queue/checkin-group', (req, res) => {
  const { venueId, leadUserId, members } = req.body;
  // members: [{ name, email }]

  if (!venueId || !leadUserId || !members || !members.length) {
    return res.status(400).json({ error: 'venueId, leadUserId, and members required' });
  }

  const venue = venues[venueId];
  if (!venue) return res.status(404).json({ error: 'Venue not found' });

  const lead = users[leadUserId];
  if (!lead) return res.status(404).json({ error: 'Lead user not found' });

  // Register/find member users
  const resolvedMembers = [
    { userId: leadUserId, name: lead.name, checkedIn: true, arrivedAtVenue: false }
  ];

  for (const m of members) {
    if (!m.name) continue;
    let mUser = Object.values(users).find(u => u.email === m.email);
    if (!mUser) {
      const mid = uuidv4();
      users[mid] = {
        id: mid,
        name: m.name,
        email: m.email || `guest_${mid.slice(0,6)}@digqueue.app`,
        role: 'user',
        socketId: null
      };
      mUser = users[mid];
    }
    resolvedMembers.push({ userId: mUser.id, name: mUser.name, checkedIn: false, arrivedAtVenue: false });
  }

  const entryId = uuidv4();
  const entry = {
    id: entryId,
    venueId,
    type: 'group',
    leadUserId,
    members: resolvedMembers,
    position: venue.queue.length + 1,
    status: 'waiting',
    checkInTime: new Date().toISOString(),
    callTime: null,
    pushbacks: 0,
    maxPushbacks: 5,
    windowMinutes: venue.windowMinutes || 10
  };

  queueEntries[entryId] = entry;
  venue.queue.push(entryId);
  reindexQueue(venueId);
  broadcastVenueUpdate(venueId);

  if (venue.isOpen && venue.queue.length === 1) {
    callEntry(entryId);
  }

  res.json({ entry: { ...entry, position: venue.queue.indexOf(entryId) + 1 } });
});

// POST confirm member arrived (group)
app.post('/api/queue/:entryId/member-arrived', (req, res) => {
  const entry = queueEntries[req.params.entryId];
  if (!entry) return res.status(404).json({ error: 'Entry not found' });

  const { userId } = req.body;
  const member = entry.members.find(m => m.userId === userId);
  if (!member) return res.status(404).json({ error: 'Member not in this entry' });

  member.arrivedAtVenue = true;
  res.json(entry);
  broadcastVenueUpdate(entry.venueId);
});

// POST venue staff confirms entry arrived (walk-in)
app.post('/api/queue/:entryId/arrived', (req, res) => {
  const entry = queueEntries[req.params.entryId];
  if (!entry) return res.status(404).json({ error: 'Entry not found' });

  const venue = venues[entry.venueId];
  if (!venue) return res.status(404).json({ error: 'Venue not found' });

  if (entry.type === 'group') {
    // Only members who are present get in; absent members are removed
    const present = entry.members.filter(m => m.arrivedAtVenue || m.userId === entry.leadUserId);
    const absent = entry.members.filter(m => !m.arrivedAtVenue && m.userId !== entry.leadUserId);

    // For absent group members — they need to re-queue
    absent.forEach(m => {
      if (m.userId !== entry.leadUserId) {
        const lead = users[m.userId];
        if (lead && lead.socketId) {
          io.to(lead.socketId).emit('group_member_removed', {
            reason: 'You were not present when your group was called. Please re-queue.'
          });
        }
      }
    });

    entry.members = present;
  }

  entry.status = 'arrived';
  entry.members.forEach(m => m.arrivedAtVenue = true);

  // Remove from queue and call next
  const idx = venue.queue.indexOf(entry.id);
  if (idx !== -1) venue.queue.splice(idx, 1);
  reindexQueue(entry.venueId);
  broadcastVenueUpdate(entry.venueId);

  // Call next
  processNextInQueue(entry.venueId);

  res.json(entry);
});

// POST mark no-show manually (business)
app.post('/api/queue/:entryId/noshow', (req, res) => {
  const entry = queueEntries[req.params.entryId];
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  checkNoShow(entry.id);
  res.json({ ok: true });
});

// DELETE leave queue
app.delete('/api/queue/:entryId', (req, res) => {
  const entry = queueEntries[req.params.entryId];
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  removeFromQueue(entry.venueId, entry.id, 'removed');
  res.json({ ok: true });
});

// GET queue entry status
app.get('/api/queue/:entryId', (req, res) => {
  const entry = queueEntries[req.params.entryId];
  if (!entry) return res.status(404).json({ error: 'Entry not found' });
  const venue = venues[entry.venueId];
  res.json({
    ...entry,
    position: venue ? venue.queue.indexOf(entry.id) + 1 : null,
    venueName: venue?.name
  });
});

// GET user's active queue entries
app.get('/api/users/:userId/queue', (req, res) => {
  const entries = Object.values(queueEntries).filter(e =>
    e.members.some(m => m.userId === req.params.userId) &&
    ['waiting', 'called'].includes(e.status)
  ).map(e => {
    const venue = venues[e.venueId];
    return {
      ...e,
      position: venue ? venue.queue.indexOf(e.id) + 1 : null,
      venueName: venue?.name
    };
  });
  res.json(entries);
});

// GET all users (for demo/business panel)
app.get('/api/users', (req, res) => {
  res.json(Object.values(users));
});

// ─────────────────────────────────────────────
//  SOCKET.IO
// ─────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('🔌 Socket connected:', socket.id);

  socket.on('identify', ({ userId }) => {
    if (users[userId]) {
      users[userId].socketId = socket.id;
      socket.userId = userId;
      socket.join(`user:${userId}`);
    }
  });

  socket.on('join_venue', ({ venueId }) => {
    socket.join(`venue:${venueId}`);
    const payload = buildVenuePayload(venueId);
    if (payload) socket.emit('venue_update', payload);
  });

  socket.on('leave_venue', ({ venueId }) => {
    socket.leave(`venue:${venueId}`);
  });

  // Business: call next person
  socket.on('call_next', ({ venueId }) => {
    processNextInQueue(venueId);
  });

  socket.on('disconnect', () => {
    if (socket.userId && users[socket.userId]) {
      users[socket.userId].socketId = null;
    }
    console.log('🔌 Socket disconnected:', socket.id);
  });
});

// ─────────────────────────────────────────────
//  START
// ─────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚀 DigiQueue server running at http://localhost:${PORT}\n`);
});
