const express = require('express');
const cors = require('cors');
const app = express();
app.use(express.json());
app.use(cors());

const bookings = new Map();
const idempotencyKeys = new Map();
const contentKeys = new Map();
const bookedSlots = new Set(['2026-12-01T23:00:00Z']); // Pre-occupied slot for A08 conflict testing

function buildSlots(date = '2026-12-01', timezone = 'America/New_York', slug = 'consultation') {
  const candidates = [
    { start: `${date}T10:00:00Z`, end: `${date}T10:30:00Z`, display: '10:00 AM' },
    { start: `${date}T14:00:00Z`, end: `${date}T14:30:00Z`, display: '2:00 PM' },
    { start: `${date}T16:00:00Z`, end: `${date}T16:30:00Z`, display: '4:00 PM' }
  ];
  return {
    event_type: slug,
    timezone,
    date,
    available_slots: candidates.filter(s => !bookedSlots.has(s.start))
  };
}

function handleCreateBooking(req, res) {
  const idempotencyKey = req.headers['idempotency-key'] || req.headers['x-idempotency-key'];
  const { name, phone, email, slot_start, notes } = req.body;

  // 1. Idempotency-Key deduplication
  if (idempotencyKey && idempotencyKeys.has(idempotencyKey)) {
    return res.json(idempotencyKeys.get(idempotencyKey));
  }

  // 2. Content-based deduplication (same caller name + slot)
  const contentKey = `${(name || '').toLowerCase().trim()}::${slot_start}`;
  if (contentKeys.has(contentKey)) {
    const existing = contentKeys.get(contentKey);
    if (idempotencyKey) idempotencyKeys.set(idempotencyKey, existing);
    return res.json(existing);
  }

  if (!name || !slot_start) {
    return res.status(400).json({ error: 'Name and slot_start are required' });
  }

  // 3. Reject conflicting booking by a DIFFERENT caller for an already-taken slot (Test A08)
  if (bookedSlots.has(slot_start)) {
    return res.status(409).json({
      error: 'SLOT_UNAVAILABLE',
      message: `Slot ${slot_start} is already booked. Please choose another available time.`
    });
  }

  const bookingId = 'cal_' + Math.random().toString(36).substring(2, 9);
  const booking = {
    id: bookingId,
    status: 'CONFIRMED',
    event_type: 'consultation',
    customer: { name, phone: phone || null, email: email || null },
    slot_start,
    notes: notes || null,
    created_at: new Date().toISOString()
  };

  bookings.set(bookingId, booking);
  contentKeys.set(contentKey, booking);
  if (idempotencyKey) idempotencyKeys.set(idempotencyKey, booking);

  console.log(`[Calnode] Booking CONFIRMED: ${bookingId} for ${name} at ${slot_start}`);
  res.status(201).json(booking);
}

// SOW 037 Endpoints
app.get('/api/v1/availability', (req, res) => {
  const { date = '2026-12-01', timezone = 'America/New_York', event_type = 'consultation' } = req.query;
  res.json(buildSlots(date, timezone, event_type));
});
app.post('/api/v1/bookings', handleCreateBooking);
app.get('/api/v1/bookings/:id', (req, res) => {
  const b = bookings.get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  res.json(b);
});

// SOW 2 (tact-orch-001) Compatible Endpoints
app.get('/v1/event-types/:slug/slots', (req, res) => {
  const { date = '2026-12-01', timezone = 'America/New_York' } = req.query;
  res.json(buildSlots(date, timezone, req.params.slug));
});
app.post('/v1/bookings', handleCreateBooking);

app.get('/health', (req, res) => res.json({ status: 'OK', service: 'Calnode', bookings: bookings.size }));

const PORT = process.env.CALNODE_PORT || 4000;
app.listen(PORT, '0.0.0.0', () => console.log(`Calnode running on port ${PORT}`));
