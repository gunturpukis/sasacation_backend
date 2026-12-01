// src/controllers/orgOperationsController.js
// Fase 4 — Trip Operations: trip instance, manifest, assignment, operational
// tasks, readiness/completion lifecycle, dan ringkasan operasional.
//
// Akses:
//   - owner/admin/operations/finance : baca penuh seluruh trip organisasi.
//   - staff (field/guide)            : hanya trip yang di-assign, dan manifest
//                                      dibatasi (tanpa email/identitas/finansial).
//   - tulis (trip/assignment/task)   : owner/admin/operations.
//   - assignee non-manage            : hanya boleh mengubah status task miliknya.

const pool = require('../config/db');
const { recordAudit } = require('../services/auditLogService');
const { UUID_RE } = require('../middleware/organization');

const TRIP_STATUSES = ['planning', 'ready', 'in_progress', 'completed', 'cancelled'];
const TASK_STATUSES = ['todo', 'in_progress', 'done', 'cancelled'];
const TASK_PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const ASSIGNMENT_TYPES = ['guide', 'coordinator', 'operations', 'driver', 'other'];
const PRIVILEGED_ROLES = ['owner', 'admin', 'operations', 'finance'];
const MANAGE_ROLES = ['owner', 'admin', 'operations'];
const FORCE_ROLES = ['owner', 'admin'];
const TRIP_TRANSITIONS = {
  planning: ['ready', 'cancelled'],
  ready: ['in_progress', 'cancelled'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 2000;
const MAX_NOTES = 2000;

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

function pagination(req) {
  let limit = Number.parseInt(req.query.limit, 10);
  let offset = Number.parseInt(req.query.offset, 10);
  if (!Number.isFinite(limit)) limit = 50;
  if (!Number.isFinite(offset)) offset = 0;
  limit = Math.min(Math.max(limit, 1), 100);
  offset = Math.max(offset, 0);
  return { limit, offset };
}

function parseTimestamp(v) {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== 'string' && typeof v !== 'number') return { ok: false };
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return { ok: false };
  return { ok: true, value: d.toISOString() };
}

function optString(body, key, max) {
  const v = body[key];
  if (v === undefined) return { present: false };
  if (v === null) return { present: true, value: null };
  if (typeof v !== 'string') return { present: true, error: `${key} harus string` };
  const value = v.trim();
  if (value.length > max) return { present: true, error: `${key} maks ${max} karakter` };
  return { present: true, value: value || null };
}

function parseBool(v, name) {
  if (typeof v !== 'boolean') return { error: `${name} harus boolean` };
  return { value: v };
}

// ─── Access helpers ────────────────────────────────────────────────────────

async function findTrip(organizationId, tripId) {
  if (!isUuid(tripId)) return null;
  const { rows } = await pool.query(
    `SELECT t.*, d.departure_at, d.return_at, d.capacity, d.seats_taken,
            d.status AS departure_status, d.package_id,
            p.title AS package_title, p.slug AS package_slug, p.destination
     FROM trips t
     JOIN departures d ON d.id = t.departure_id
     JOIN travel_packages p ON p.id = d.package_id
     WHERE t.id = $1 AND t.organization_id = $2`,
    [tripId, organizationId]
  );
  return rows[0] || null;
}

// Mengembalikan { trip, privileged } bila boleh diakses, atau null (→ 404).
async function loadTripForAccess(organizationId, tripId, membership) {
  const trip = await findTrip(organizationId, tripId);
  if (!trip) return null;
  if (PRIVILEGED_ROLES.includes(membership.role)) {
    return { trip, privileged: true };
  }
  const assigned = await pool.query(
    `SELECT 1 FROM trip_assignments WHERE trip_id = $1 AND membership_id = $2 LIMIT 1`,
    [trip.id, membership.id]
  );
  if (!assigned.rowCount) return null;
  return { trip, privileged: false };
}

async function assertMembershipInOrg(organizationId, membershipId) {
  if (!isUuid(membershipId)) return null;
  const { rows } = await pool.query(
    `SELECT id, user_id, role, status FROM organization_memberships
     WHERE id = $1 AND organization_id = $2 AND status = 'active'`,
    [membershipId, organizationId]
  );
  return rows[0] || null;
}

function tripView(row) {
  return {
    ...row,
    seats_available: Math.max(row.capacity - row.seats_taken, 0),
  };
}

// ─── Trips ─────────────────────────────────────────────────────────────────

const listTrips = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !TRIP_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status trip tidak valid' });
  }
  const departureId = typeof req.query.departure_id === 'string' ? req.query.departure_id : null;
  if (departureId && !isUuid(departureId)) {
    return res.status(400).json({ success: false, message: 'departure_id harus UUID' });
  }
  const privileged = PRIVILEGED_ROLES.includes(req.membership.role);

  try {
    const params = [req.organization.id];
    let where = 't.organization_id = $1';
    if (status) {
      params.push(status);
      where += ` AND t.status = $${params.length}`;
    }
    if (departureId) {
      params.push(departureId);
      where += ` AND t.departure_id = $${params.length}`;
    }
    if (!privileged) {
      params.push(req.membership.id);
      where += ` AND EXISTS (
        SELECT 1 FROM trip_assignments a
        WHERE a.trip_id = t.id AND a.membership_id = $${params.length}
      )`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT t.*, d.departure_at, d.return_at, d.capacity, d.seats_taken,
              d.status AS departure_status, d.package_id,
              p.title AS package_title, p.destination,
              (SELECT count(*)::int FROM trip_assignments a WHERE a.trip_id = t.id) AS assignment_count,
              (SELECT count(*)::int FROM operational_tasks ot
                WHERE ot.trip_id = t.id AND ot.status NOT IN ('done','cancelled')) AS open_task_count
       FROM trips t
       JOIN departures d ON d.id = t.departure_id
       JOIN travel_packages p ON p.id = d.package_id
       WHERE ${where}
       ORDER BY d.departure_at ASC, t.id ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows.map(tripView), meta: { limit, offset } });
  } catch (e) {
    console.error('[listTrips] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createTrip = async (req, res) => {
  const body = req.body || {};
  if (!isUuid(body.departure_id)) {
    return res.status(400).json({ success: false, message: 'departure_id wajib UUID' });
  }
  const notes = optString(body, 'notes', MAX_NOTES);
  if (notes.error) return res.status(400).json({ success: false, message: notes.error });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dep = await client.query(
      `SELECT id FROM departures WHERE id = $1 AND organization_id = $2`,
      [body.departure_id, req.organization.id]
    );
    if (!dep.rowCount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, message: 'departure_id tidak ditemukan di organisasi ini' });
    }

    const ins = await client.query(
      `INSERT INTO trips (organization_id, departure_id, status, notes, created_by)
       VALUES ($1,$2,'planning',$3,$4)
       RETURNING *`,
      [req.organization.id, body.departure_id, notes.value ?? null, req.user.id]
    );
    const trip = ins.rows[0];
    await client.query(
      `INSERT INTO trip_status_history (trip_id, from_status, to_status, reason, actor_user_id)
       VALUES ($1, NULL, 'planning', 'trip created', $2)`,
      [trip.id, req.user.id]
    );
    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'operations.trip.created',
      resourceType: 'trip',
      resourceId: trip.id,
      metadata: { departure_id: trip.departure_id, status: trip.status },
      req,
    });
    return res.status(201).json({ success: true, data: trip });
  } catch (e) {
    await client.query('ROLLBACK');
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Departure ini sudah memiliki trip aktif' });
    }
    console.error('[createTrip] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

const getTrip = async (req, res) => {
  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    const { trip, privileged } = access;

    const [assignmentRes, taskSummaryRes] = await Promise.all([
      pool.query(
        `SELECT a.id, a.assignment_type, a.created_at, a.membership_id,
                m.role, u.name AS user_name, u.email AS user_email
         FROM trip_assignments a
         JOIN organization_memberships m ON m.id = a.membership_id
         JOIN users u ON u.id = m.user_id
         WHERE a.trip_id = $1
         ORDER BY a.created_at, a.id`,
        [trip.id]
      ),
      pool.query(
        `SELECT status, count(*)::int AS count
         FROM operational_tasks WHERE trip_id = $1 GROUP BY status`,
        [trip.id]
      ),
    ]);

    const assignments = assignmentRes.rows.map((a) => ({
      id: a.id,
      membership_id: a.membership_id,
      user_name: a.user_name,
      role: a.role,
      assignment_type: a.assignment_type,
      created_at: a.created_at,
      ...(privileged ? { user_email: a.user_email } : {}),
    }));

    const data = {
      trip: tripView(trip),
      assignments,
      tasks_summary: Object.fromEntries(taskSummaryRes.rows.map((r) => [r.status, r.count])),
    };

    if (privileged) {
      const history = await pool.query(
        `SELECT h.*, u.name AS actor_name
         FROM trip_status_history h
         LEFT JOIN users u ON u.id = h.actor_user_id
         WHERE h.trip_id = $1
         ORDER BY h.created_at, h.id`,
        [trip.id]
      );
      data.history = history.rows;
    }

    return res.json({ success: true, data });
  } catch (e) {
    console.error('[getTrip] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateTrip = async (req, res) => {
  const body = req.body || {};
  const hasStatus = body.status !== undefined;
  const notes = optString(body, 'notes', MAX_NOTES);
  if (notes.error) return res.status(400).json({ success: false, message: notes.error });
  if (!hasStatus && !notes.present) {
    return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (!isUuid(req.params.tripId)) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    }
    const found = await client.query(
      `SELECT * FROM trips WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
      [req.params.tripId, req.organization.id]
    );
    if (!found.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    }
    const trip = found.rows[0];

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
    let history = null;

    if (hasStatus) {
      if (!TRIP_STATUSES.includes(body.status)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, message: 'status trip tidak valid' });
      }
      if (body.status === trip.status) {
        if (!notes.present) {
          await client.query('COMMIT');
          return res.json({ success: true, message: 'Status tidak berubah', data: trip });
        }
      } else {
        const allowed = TRIP_TRANSITIONS[trip.status] || [];
        if (!allowed.includes(body.status)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            success: false,
            message: `Transisi '${trip.status}' -> '${body.status}' tidak diizinkan`,
          });
        }

        if (body.status === 'ready') {
          const pending = await client.query(
            `SELECT count(*)::int AS count FROM operational_tasks
             WHERE trip_id = $1 AND required = TRUE AND status NOT IN ('done','cancelled')`,
            [trip.id]
          );
          const pendingCount = pending.rows[0].count;
          const canForce = body.force === true && FORCE_ROLES.includes(req.membership.role);
          if (pendingCount > 0 && !canForce) {
            await client.query('ROLLBACK');
            return res.status(409).json({
              success: false,
              message: `Masih ada ${pendingCount} task wajib belum selesai (owner/admin bisa force)`,
              meta: { pending_required_tasks: pendingCount },
            });
          }
        }

        push('status', body.status);
        if (body.status === 'in_progress') {
          sets.push('started_at = COALESCE(started_at, NOW())');
        } else if (body.status === 'completed') {
          sets.push('started_at = COALESCE(started_at, NOW())');
          sets.push('completed_at = NOW()');
        } else if (body.status === 'cancelled') {
          sets.push('cancelled_at = NOW()');
        }
        history = {
          from: trip.status,
          to: body.status,
          reason: typeof body.reason === 'string' ? body.reason.trim().slice(0, MAX_DESCRIPTION) || null : null,
        };
      }
    }

    if (notes.present) push('notes', notes.value);
    sets.push('updated_at = NOW()');
    vals.push(trip.id);

    const upd = await client.query(
      `UPDATE trips SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );

    if (history) {
      await client.query(
        `INSERT INTO trip_status_history (trip_id, from_status, to_status, reason, actor_user_id)
         VALUES ($1,$2,$3,$4,$5)`,
        [trip.id, history.from, history.to, history.reason, req.user.id]
      );
    }

    await client.query('COMMIT');
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: history ? 'operations.trip.status_changed' : 'operations.trip.updated',
      resourceType: 'trip',
      resourceId: upd.rows[0].id,
      metadata: history
        ? { from: history.from, to: history.to, reason: history.reason }
        : { fields: Object.keys(req.body || {}) },
      req,
    });
    return res.json({ success: true, data: upd.rows[0] });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[updateTrip] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  } finally {
    client.release();
  }
};

// ─── Manifest ──────────────────────────────────────────────────────────────

const getManifest = async (req, res) => {
  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    const { trip, privileged } = access;

    const bookings = await pool.query(
      `SELECT id, booking_code, status, participant_count, total, currency, created_at
       FROM package_bookings
       WHERE organization_id = $1 AND departure_id = $2
         AND status IN ('confirmed','completed')
       ORDER BY created_at, id`,
      [req.organization.id, trip.departure_id]
    );

    const ids = bookings.rows.map((b) => b.id);
    let participants = [];
    if (ids.length) {
      const p = await pool.query(
        `SELECT id, booking_id, full_name, email, phone, identity_number, special_requests
         FROM booking_participants
         WHERE booking_id = ANY($1)
         ORDER BY created_at, id`,
        [ids]
      );
      participants = p.rows;
    }

    const byBooking = new Map();
    for (const p of participants) {
      if (!byBooking.has(p.booking_id)) byBooking.set(p.booking_id, []);
      const row = privileged
        ? {
            id: p.id,
            full_name: p.full_name,
            email: p.email,
            phone: p.phone,
            identity_number: p.identity_number,
            special_requests: p.special_requests,
          }
        : {
            id: p.id,
            full_name: p.full_name,
            phone: p.phone,
            special_requests: p.special_requests,
          };
      byBooking.get(p.booking_id).push(row);
    }

    const data = bookings.rows.map((b) => {
      const common = {
        id: b.id,
        booking_code: b.booking_code,
        status: b.status,
        participant_count: b.participant_count,
      };
      return {
        ...common,
        ...(privileged ? { total: b.total, currency: b.currency, created_at: b.created_at } : {}),
        participants: byBooking.get(b.id) || [],
      };
    });

    return res.json({
      success: true,
      data: {
        trip_id: trip.id,
        departure_id: trip.departure_id,
        departure_at: trip.departure_at,
        package_title: trip.package_title,
        summary: {
          bookings: data.length,
          participants: data.reduce((n, b) => n + b.participant_count, 0),
        },
        bookings: data,
      },
    });
  } catch (e) {
    console.error('[getManifest] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Assignments ───────────────────────────────────────────────────────────

const listAssignments = async (req, res) => {
  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    const { trip, privileged } = access;
    const { rows } = await pool.query(
      `SELECT a.id, a.membership_id, a.assignment_type, a.created_at,
              m.role, u.name AS user_name, u.email AS user_email
       FROM trip_assignments a
       JOIN organization_memberships m ON m.id = a.membership_id
       JOIN users u ON u.id = m.user_id
       WHERE a.trip_id = $1
       ORDER BY a.created_at, a.id`,
      [trip.id]
    );
    return res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        membership_id: r.membership_id,
        assignment_type: r.assignment_type,
        role: r.role,
        user_name: r.user_name,
        created_at: r.created_at,
        ...(privileged ? { user_email: r.user_email } : {}),
      })),
    });
  } catch (e) {
    console.error('[listAssignments] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createAssignment = async (req, res) => {
  const body = req.body || {};
  const assignmentType = body.assignment_type === undefined ? 'guide' : body.assignment_type;
  if (!ASSIGNMENT_TYPES.includes(assignmentType)) {
    return res.status(400).json({ success: false, message: 'assignment_type tidak valid' });
  }
  if (!isUuid(body.membership_id)) {
    return res.status(400).json({ success: false, message: 'membership_id wajib UUID' });
  }

  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });

    const member = await assertMembershipInOrg(req.organization.id, body.membership_id);
    if (!member) {
      return res.status(400).json({ success: false, message: 'membership_id tidak aktif di organisasi ini' });
    }

    const { rows } = await pool.query(
      `INSERT INTO trip_assignments (trip_id, membership_id, assignment_type, created_by)
       VALUES ($1,$2,$3,$4)
       RETURNING *`,
      [access.trip.id, member.id, assignmentType, req.user.id]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'operations.assignment.created',
      resourceType: 'assignment',
      resourceId: rows[0].id,
      metadata: { trip_id: access.trip.id, membership_id: rows[0].membership_id, type: rows[0].assignment_type },
      req,
    });
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ success: false, message: 'Anggota sudah di-assign dengan tipe ini' });
    }
    console.error('[createAssignment] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const deleteAssignment = async (req, res) => {
  if (!isUuid(req.params.assignmentId)) {
    return res.status(404).json({ success: false, message: 'Assignment tidak ditemukan' });
  }
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM trip_assignments a
       USING trips t
       WHERE a.id = $1 AND a.trip_id = t.id
         AND t.id = $2 AND t.organization_id = $3`,
      [req.params.assignmentId, req.params.tripId, req.organization.id]
    );
    if (!rowCount) return res.status(404).json({ success: false, message: 'Assignment tidak ditemukan' });
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'operations.assignment.deleted',
      resourceType: 'assignment',
      resourceId: req.params.assignmentId,
      metadata: { trip_id: req.params.tripId },
      req,
    });
    return res.json({ success: true, message: 'Assignment dihapus' });
  } catch (e) {
    console.error('[deleteAssignment] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Operational tasks ─────────────────────────────────────────────────────

function taskView(row) {
  return row;
}

const listTasks = async (req, res) => {
  const { limit, offset } = pagination(req);
  const status = typeof req.query.status === 'string' ? req.query.status : null;
  if (status && !TASK_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status task tidak valid' });
  }
  const assignedToMe = req.query.assigned_to_me === 'true';

  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    const params = [access.trip.id];
    let where = 'ot.trip_id = $1';
    if (status) {
      params.push(status);
      where += ` AND ot.status = $${params.length}`;
    }
    if (assignedToMe) {
      params.push(req.membership.id);
      where += ` AND ot.assigned_to_membership_id = $${params.length}`;
    }
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT ot.*, u.name AS assignee_name
       FROM operational_tasks ot
       LEFT JOIN organization_memberships m ON m.id = ot.assigned_to_membership_id
       LEFT JOIN users u ON u.id = m.user_id
       WHERE ${where}
       ORDER BY (ot.status IN ('done','cancelled')) ASC, ot.due_at NULLS LAST, ot.created_at
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, data: rows.map(taskView), meta: { limit, offset } });
  } catch (e) {
    console.error('[listTasks] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const createTask = async (req, res) => {
  const body = req.body || {};
  const title = optString(body, 'title', MAX_TITLE);
  if (!title.present || !title.value) {
    return res.status(400).json({ success: false, message: 'title wajib diisi' });
  }
  const description = optString(body, 'description', MAX_DESCRIPTION);
  if (description.error) return res.status(400).json({ success: false, message: description.error });

  const status = body.status === undefined ? 'todo' : body.status;
  if (!TASK_STATUSES.includes(status)) {
    return res.status(400).json({ success: false, message: 'status task tidak valid' });
  }
  const priority = body.priority === undefined ? 'normal' : body.priority;
  if (!TASK_PRIORITIES.includes(priority)) {
    return res.status(400).json({ success: false, message: 'priority tidak valid' });
  }
  let required = false;
  if (body.required !== undefined) {
    const r = parseBool(body.required, 'required');
    if (r.error) return res.status(400).json({ success: false, message: r.error });
    required = r.value;
  }
  let dueAt = null;
  if (body.due_at !== undefined && body.due_at !== null) {
    const r = parseTimestamp(body.due_at);
    if (!r.ok) return res.status(400).json({ success: false, message: 'due_at tidak valid' });
    dueAt = r.value;
  }
  let assignee = null;
  if (body.assigned_to_membership_id !== undefined && body.assigned_to_membership_id !== null) {
    assignee = await assertMembershipInOrg(req.organization.id, body.assigned_to_membership_id);
    if (!assignee) {
      return res.status(400).json({ success: false, message: 'assigned_to_membership_id tidak aktif di organisasi ini' });
    }
  }

  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });
    const { rows } = await pool.query(
      `INSERT INTO operational_tasks
         (organization_id, trip_id, title, description, status, priority, required,
          due_at, assigned_to_membership_id, completed_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
               CASE WHEN $5 = 'done' THEN NOW() ELSE NULL END, $10)
       RETURNING *`,
      [
        req.organization.id,
        access.trip.id,
        title.value,
        description.value ?? null,
        status,
        priority,
        required,
        dueAt,
        assignee ? assignee.id : null,
        req.user.id,
      ]
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'operations.task.created',
      resourceType: 'task',
      resourceId: rows[0].id,
      metadata: { trip_id: access.trip.id, status: rows[0].status, priority: rows[0].priority },
      req,
    });
    return res.status(201).json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[createTask] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

const updateTask = async (req, res) => {
  const body = req.body || {};
  try {
    const access = await loadTripForAccess(req.organization.id, req.params.tripId, req.membership);
    if (!access) return res.status(404).json({ success: false, message: 'Trip tidak ditemukan' });

    if (!isUuid(req.params.taskId)) {
      return res.status(404).json({ success: false, message: 'Task tidak ditemukan' });
    }
    const found = await pool.query(
      `SELECT * FROM operational_tasks
       WHERE id = $1 AND trip_id = $2 AND organization_id = $3`,
      [req.params.taskId, access.trip.id, req.organization.id]
    );
    if (!found.rowCount) return res.status(404).json({ success: false, message: 'Task tidak ditemukan' });
    const task = found.rows[0];

    const canManage = MANAGE_ROLES.includes(req.membership.role);
    if (!canManage) {
      if (task.assigned_to_membership_id !== req.membership.id) {
        return res.status(403).json({ success: false, message: 'Task ini bukan milik Anda' });
      }
      const extra = Object.keys(body).filter((k) => k !== 'status');
      if (extra.length) {
        return res.status(403).json({ success: false, message: 'Anda hanya boleh mengubah status task' });
      }
    }

    const sets = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if ('title' in body) {
      const title = optString(body, 'title', MAX_TITLE);
      if (!title.value) return res.status(400).json({ success: false, message: 'title wajib diisi' });
      push('title', title.value);
    }
    if ('description' in body) {
      const d = optString(body, 'description', MAX_DESCRIPTION);
      if (d.error) return res.status(400).json({ success: false, message: d.error });
      push('description', d.value);
    }
    if ('status' in body) {
      if (!TASK_STATUSES.includes(body.status)) {
        return res.status(400).json({ success: false, message: 'status task tidak valid' });
      }
      push('status', body.status);
      if (body.status === 'done') {
        sets.push('completed_at = COALESCE(completed_at, NOW())');
      } else {
        sets.push('completed_at = NULL');
      }
    }
    if ('priority' in body) {
      if (!TASK_PRIORITIES.includes(body.priority)) {
        return res.status(400).json({ success: false, message: 'priority tidak valid' });
      }
      push('priority', body.priority);
    }
    if ('required' in body) {
      const r = parseBool(body.required, 'required');
      if (r.error) return res.status(400).json({ success: false, message: r.error });
      push('required', r.value);
    }
    if ('due_at' in body) {
      const r = parseTimestamp(body.due_at);
      if (!r.ok) return res.status(400).json({ success: false, message: 'due_at tidak valid' });
      push('due_at', r.value);
    }
    if ('assigned_to_membership_id' in body) {
      if (body.assigned_to_membership_id === null) {
        push('assigned_to_membership_id', null);
      } else {
        const m = await assertMembershipInOrg(req.organization.id, body.assigned_to_membership_id);
        if (!m) {
          return res.status(400).json({ success: false, message: 'assigned_to_membership_id tidak aktif di organisasi ini' });
        }
        push('assigned_to_membership_id', m.id);
      }
    }

    if (!sets.length) {
      return res.status(400).json({ success: false, message: 'Tidak ada field untuk diupdate' });
    }
    sets.push('updated_at = NOW()');
    vals.push(task.id);

    const { rows } = await pool.query(
      `UPDATE operational_tasks SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`,
      vals
    );
    await recordAudit({
      organizationId: req.organization.id,
      actorUserId: req.user.id,
      action: 'operations.task.updated',
      resourceType: 'task',
      resourceId: rows[0].id,
      metadata: { trip_id: req.params.tripId, fields: Object.keys(req.body || {}) },
      req,
    });
    return res.json({ success: true, data: rows[0] });
  } catch (e) {
    console.error('[updateTask] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Operational summary (reports) ─────────────────────────────────────────

const getOperationsSummary = async (req, res) => {
  try {
    const orgId = req.organization.id;
    const [tripCounts, taskCounts, bookingAgg, nextDepartures] = await Promise.all([
      pool.query(
        `SELECT status, count(*)::int AS count FROM trips
         WHERE organization_id = $1 GROUP BY status`,
        [orgId]
      ),
      pool.query(
        `SELECT
           count(*) FILTER (WHERE status IN ('todo','in_progress'))::int AS open_tasks,
           count(*) FILTER (WHERE status IN ('todo','in_progress')
                              AND due_at IS NOT NULL AND due_at < NOW())::int AS overdue_tasks
         FROM operational_tasks WHERE organization_id = $1`,
        [orgId]
      ),
      pool.query(
        `SELECT count(*)::int AS bookings,
                COALESCE(sum(participant_count), 0)::int AS participants,
                COALESCE(sum(total), 0) AS confirmed_value
         FROM package_bookings
         WHERE organization_id = $1 AND status IN ('confirmed','completed')`,
        [orgId]
      ),
      pool.query(
        `SELECT d.id, d.departure_at, d.capacity, d.seats_taken, d.status,
                p.title AS package_title, p.destination
         FROM departures d
         JOIN travel_packages p ON p.id = d.package_id
         WHERE d.organization_id = $1 AND d.departure_at >= NOW()
           AND d.status IN ('scheduled','open')
         ORDER BY d.departure_at ASC
         LIMIT 5`,
        [orgId]
      ),
    ]);

    const trips = Object.fromEntries(TRIP_STATUSES.map((s) => [s, 0]));
    for (const r of tripCounts.rows) trips[r.status] = r.count;

    return res.json({
      success: true,
      data: {
        trips,
        tasks: taskCounts.rows[0],
        bookings: bookingAgg.rows[0],
        next_departures: nextDepartures.rows.map((d) => ({
          ...d,
          seats_available: Math.max(d.capacity - d.seats_taken, 0),
        })),
      },
    });
  } catch (e) {
    console.error('[getOperationsSummary] gagal:', e.message);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = {
  listTrips,
  createTrip,
  getTrip,
  updateTrip,
  getManifest,
  listAssignments,
  createAssignment,
  deleteAssignment,
  listTasks,
  createTask,
  updateTask,
  getOperationsSummary,
};
