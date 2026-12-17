import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { databaseExists, openLocalDatabase } from './database.js';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
let pool;
const port = Number(process.env.PORT || 4173);
const localOrigin = `http://127.0.0.1:${port}`;
const maxRequestBytes = 1024 * 1024;
const sessionLifetimeMs = 12 * 60 * 60 * 1000;
const activeSessions = new Map();
let unlockAttempts = [];

function activeSessionFromRequest(req) {
  const sessionCookie = String(req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('parfum_session='));
  const sessionId = sessionCookie?.slice('parfum_session='.length);
  if (!sessionId) return null;
  const expiresAt = activeSessions.get(sessionId);
  if (!expiresAt) return null;
  if (expiresAt <= Date.now()) {
    activeSessions.delete(sessionId);
    return null;
  }
  return sessionId;
}

const stages = new Set(['selection', 'lab_availability', 'sample_weighing', 'reweigh', 'sample_evaluation', 'commercial_review', 'client_sample']);
const participantRoles = new Set(['commercial', 'assistant_commercial', 'parfumeur', 'a_classer']);
const transitions = {
  selection: ['lab_availability'],
  lab_availability: ['sample_weighing', 'reweigh'],
  sample_weighing: ['sample_evaluation'],
  reweigh: ['sample_evaluation'],
  sample_evaluation: ['commercial_review'],
  commercial_review: ['client_sample']
};
const statuses = new Set(['in_progress', 'finished']);
const decisions = new Set(['pending', 'won', 'lost']);

const projectSelect = `
  SELECT p.*,
    COALESCE((SELECT json_group_array(json_object('id', x.id, 'name', x.name, 'organization', x.organization, 'role', x.role) ORDER BY x.role, x.name)
      FROM project_participants pp JOIN participants x ON x.id = pp.participant_id WHERE pp.project_id = p.id), '[]') AS participants,
    COALESCE((SELECT json_group_array(json_object('id', r.id, 'label', r.label, 'details', r.details) ORDER BY r.label)
      FROM project_references pr JOIN product_references r ON r.id = pr.reference_id WHERE pr.project_id = p.id), '[]') AS "references",
    (SELECT count(*) FROM project_notes n WHERE n.project_id = p.id) AS note_count,
    (SELECT json_object('id', n.id, 'body', n.body, 'created_at', n.created_at)
      FROM project_notes n WHERE n.project_id = p.id AND n.show_on_dashboard
      ORDER BY n.created_at DESC LIMIT 1) AS dashboard_note
  FROM projects p`;

function send(res, status, value, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}

async function bodyOf(req) {
  let raw = '';
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxRequestBytes) {
      const error = new Error('Requête trop volumineuse.');
      error.statusCode = 413;
      throw error;
    }
    raw += chunk;
  }
  return raw ? JSON.parse(raw) : {};
}

function cleanString(value, max = 5000) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function cleanList(value, maxItems = 40) {
  if (!Array.isArray(value)) return [];
  const unique = new Map();
  for (const item of value) {
    const text = cleanString(item, 120);
    if (text) unique.set(text.toLocaleLowerCase('fr-FR'), text);
    if (unique.size >= maxItems) break;
  }
  return [...unique.values()];
}

function calendarEventData(data) {
  const title = cleanString(data.title, 160);
  const date = cleanString(data.date, 10);
  const allDay = Boolean(data.all_day);
  const startTime = allDay ? '00:00' : cleanString(data.start_time, 5);
  const endTime = allDay ? '23:59' : cleanString(data.end_time, 5);
  const startsAt = `${date}T${startTime}`;
  const endsAt = `${date}T${endTime}`;
  if (!title) return { error: 'Le titre du rendez-vous est obligatoire.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime) || !Number.isFinite(Date.parse(startsAt)) || !Number.isFinite(Date.parse(endsAt)) || endsAt <= startsAt) {
    return { error: 'Vérifiez la date et les heures du rendez-vous.' };
  }
  return { title, startsAt, endsAt, allDay, location: cleanString(data.location, 240), details: cleanString(data.details, 5000) };
}

async function writeCalendarEvent(req, res, id = null) {
  const data = calendarEventData(await bodyOf(req));
  if (data.error) return send(res, 400, { error: data.error });
  if (id) {
    const result = await pool.query(
      'UPDATE calendar_events SET title=$1, starts_at=$2, ends_at=$3, all_day=$4, location=$5, details=$6, updated_at=now() WHERE id=$7 RETURNING id',
      [data.title, data.startsAt, data.endsAt, data.allDay, data.location, data.details, id]);
    if (!result.rowCount) return send(res, 404, { error: 'Rendez-vous introuvable.' });
    const saved = await pool.query('SELECT * FROM calendar_events WHERE id=$1', [id]);
    return send(res, 200, saved.rows[0]);
  }
  const result = await pool.query(
    'INSERT INTO calendar_events(title, starts_at, ends_at, all_day, location, details) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [data.title, data.startsAt, data.endsAt, data.allDay, data.location, data.details]);
  const saved = await pool.query('SELECT * FROM calendar_events WHERE id=$1', [result.rows[0].id]);
  return send(res, 201, saved.rows[0]);
}

function perfumeData(data) {
  const name = cleanString(data.name, 240);
  if (!name) return { error: 'Le nom du parfum est obligatoire.' };
  return {
    name,
    brand: cleanString(data.brand, 240),
    topNotes: JSON.stringify(cleanList(data.top_notes)),
    heartNotes: JSON.stringify(cleanList(data.heart_notes)),
    baseNotes: JSON.stringify(cleanList(data.base_notes)),
    accords: JSON.stringify(cleanList(data.accords))
  };
}

async function writePerfume(req, res, id = null) {
  const data = perfumeData(await bodyOf(req));
  if (data.error) return send(res, 400, { error: data.error });
  if (id) {
    const result = await pool.query(
      'UPDATE perfumes SET name=$1, brand=$2, top_notes=$3, heart_notes=$4, base_notes=$5, accords=$6, updated_at=now() WHERE id=$7 RETURNING id',
      [data.name, data.brand, data.topNotes, data.heartNotes, data.baseNotes, data.accords, id]);
    if (!result.rowCount) return send(res, 404, { error: 'Parfum introuvable.' });
    const saved = await pool.query('SELECT * FROM perfumes WHERE id=$1', [id]);
    return send(res, 200, saved.rows[0]);
  }
  const result = await pool.query(
    'INSERT INTO perfumes(name, brand, top_notes, heart_notes, base_notes, accords) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [data.name, data.brand, data.topNotes, data.heartNotes, data.baseNotes, data.accords]);
  const saved = await pool.query('SELECT * FROM perfumes WHERE id=$1', [result.rows[0].id]);
  return send(res, 201, saved.rows[0]);
}

async function resolveIds(client, table, values) {
  const input = Array.isArray(values) ? values : [];
  const unique = new Map();
  for (const value of input) {
    if (table === 'participants') {
      const name = cleanString(typeof value === 'string' ? value : value?.name, 240);
      const role = participantRoles.has(value?.role) ? value.role : 'parfumeur';
      if (name) unique.set(`${role}:${name.toLocaleLowerCase('fr-FR')}`, { name, role });
    } else {
      const label = cleanString(typeof value === 'string' ? value : value?.label, 240);
      if (label) unique.set(label.toLocaleLowerCase('fr-FR'), { label });
    }
  }
  const ids = [];
  for (const value of unique.values()) {
    if (table === 'participants') {
      if (value.role !== 'a_classer') {
        const existing = await client.query('SELECT id FROM participants WHERE lower(name)=lower($1) AND role=$2', [value.name, value.role]);
        if (existing.rowCount) { ids.push(existing.rows[0].id); continue; }
        const classified = await client.query("UPDATE participants SET role=$1 WHERE lower(name)=lower($2) AND role='a_classer' RETURNING id", [value.role, value.name]);
        if (classified.rowCount) { ids.push(classified.rows[0].id); continue; }
      }
      const result = await client.query(
        `INSERT INTO participants(name, role) VALUES ($1,$2)
         ON CONFLICT (lower(name), role) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`, [value.name, value.role]);
      ids.push(result.rows[0].id);
    } else {
      const result = await client.query(
        `INSERT INTO product_references(label) VALUES ($1)
         ON CONFLICT (lower(label)) DO UPDATE SET label = EXCLUDED.label
         RETURNING id`, [value.label]);
      ids.push(result.rows[0].id);
    }
  }
  return ids;
}

async function writeProject(req, res, id = null) {
  const data = await bodyOf(req);
  const title = cleanString(data.title, 240);
  if (!title) return send(res, 400, { error: 'Le nom du projet est obligatoire.' });
  const stage = stages.has(data.stage) ? data.stage : null;
  const status = statuses.has(data.status) ? data.status : 'in_progress';
  const decision = decisions.has(data.decision) ? data.decision : 'pending';
  const deadline = data.deadline || null;
  const rmcAmount = data.rmc_amount === '' || data.rmc_amount == null ? null : Number(data.rmc_amount);
  if (rmcAmount !== null && (!Number.isFinite(rmcAmount) || rmcAmount < 0 || rmcAmount > 9999999999.99)) {
    return send(res, 400, { error: 'Le RMC doit être un montant positif en euros.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let projectId = id;
    if (id) {
      const result = await client.query(
        `UPDATE projects SET title=$1, client=$2, brief=$3, stage=COALESCE($4,stage), status=$5, decision=$6, deadline=$7, rmc_amount=$8, updated_at=now()
         WHERE id=$9 RETURNING id`,
        [title, cleanString(data.client, 240), cleanString(data.brief), stage, status, decision, deadline, rmcAmount, id]);
      if (!result.rowCount) {
        await client.query('ROLLBACK');
        return send(res, 404, { error: 'Projet introuvable.' });
      }
    } else {
      const result = await client.query(
        `INSERT INTO projects(title, client, brief, stage, status, decision, deadline, rmc_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [title, cleanString(data.client, 240), cleanString(data.brief), stage || 'selection', status, decision, deadline, rmcAmount]);
      projectId = result.rows[0].id;
    }
    const people = await resolveIds(client, 'participants', data.participants);
    const refs = await resolveIds(client, 'product_references', data.references);
    await client.query('DELETE FROM project_participants WHERE project_id=$1', [projectId]);
    await client.query('DELETE FROM project_references WHERE project_id=$1', [projectId]);
    for (const personId of people) await client.query('INSERT INTO project_participants(project_id, participant_id) VALUES ($1,$2)', [projectId, personId]);
    for (const refId of refs) await client.query('INSERT INTO project_references(project_id, reference_id) VALUES ($1,$2)', [projectId, refId]);
    await client.query('COMMIT');
    const result = await pool.query(`${projectSelect} WHERE p.id=$1`, [projectId]);
    send(res, id ? 200 : 201, result.rows[0]);
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function route(req, res) {
  if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, { error: 'Hôte local non autorisé.' });
  if (req.headers.origin && req.headers.origin !== localOrigin) return send(res, 403, { error: 'Origine non autorisée.' });
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  if (pathname.startsWith('/api/')) {
    if (req.method === 'GET' && pathname === '/api/health') return send(res, 200, { ok: true, app: 'parfum-projets' });
    if (req.method === 'GET' && pathname === '/api/auth-state') {
      return send(res, 200, { configured: await databaseExists(), authenticated: Boolean(activeSessionFromRequest(req)) });
    }
    if (req.method === 'POST' && pathname === '/api/unlock') {
      const now = Date.now();
      unlockAttempts = unlockAttempts.filter(at => now - at < 60000);
      if (unlockAttempts.length >= 5) return send(res, 429, { error: 'Trop de tentatives. Réessayez dans une minute.' });
      const { password } = await bodyOf(req);
      if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
        return send(res, 400, { error: 'Le mot de passe doit contenir entre 12 et 256 caractères.' });
      }
      try {
        const verifiedDatabase = await openLocalDatabase(password);
        if (pool) await verifiedDatabase.end();
        else pool = verifiedDatabase;
        unlockAttempts = [];
        const now = Date.now();
        for (const [session, expiresAt] of activeSessions) {
          if (expiresAt <= now) activeSessions.delete(session);
        }
        const sessionId = randomBytes(32).toString('base64url');
        activeSessions.set(sessionId, now + sessionLifetimeMs);
        res.setHeader('Set-Cookie', `parfum_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200`);
        return send(res, 200, { ok: true });
      } catch (error) {
        unlockAttempts.push(now);
        console.error('Échec du déverrouillage de la base locale:', error.message);
        return send(res, 401, { error: 'Mot de passe incorrect ou base locale illisible.' });
      }
    }
    if (pathname !== '/api/shutdown') {
      if (!activeSessionFromRequest(req)) return send(res, 401, { error: 'Déverrouillez la base locale pour continuer.' });
    }
    if (!pool && pathname !== '/api/shutdown') return send(res, 423, { error: 'Déverrouillez la base locale pour continuer.' });
    if (req.method === 'POST' && pathname === '/api/shutdown') {
      const expectedToken = process.env.PARFUM_SHUTDOWN_TOKEN || '';
      const suppliedToken = String(req.headers['x-parfum-shutdown'] || '');
      if (!expectedToken || suppliedToken !== expectedToken) return send(res, 403, { error: 'Action non autorisee.' });
      send(res, 202, { ok: true });
      setTimeout(() => { void shutdown(0); }, 200);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      const result = await pool.query(`${projectSelect} ORDER BY
        CASE WHEN p.deadline < CURRENT_DATE AND p.status='in_progress' THEN 0
             WHEN p.deadline <= CURRENT_DATE + 7 AND p.status='in_progress' THEN 1 ELSE 2 END,
        p.deadline NULLS LAST, p.updated_at DESC`);
      return send(res, 200, result.rows);
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      const result = await pool.query('SELECT * FROM calendar_events ORDER BY starts_at');
      return send(res, 200, result.rows);
    }
    if (req.method === 'POST' && pathname === '/api/events') return writeCalendarEvent(req, res);
    const eventMatch = pathname.match(/^\/api\/events\/([0-9a-f-]+)$/i);
    if (eventMatch && req.method === 'PUT') return writeCalendarEvent(req, res, eventMatch[1]);
    if (eventMatch && req.method === 'DELETE') {
      const result = await pool.query('DELETE FROM calendar_events WHERE id=$1 RETURNING id', [eventMatch[1]]);
      return send(res, result.rowCount ? 200 : 404, result.rowCount ? { ok: true } : { error: 'Rendez-vous introuvable.' });
    }
    if (req.method === 'GET' && pathname === '/api/perfumes') {
      const query = cleanString(url.searchParams.get('q') || '', 240).toLocaleLowerCase('fr-FR');
      const result = await pool.query(`SELECT * FROM perfumes
        WHERE $1='' OR instr(lower(name || ' ' || brand || ' ' || top_notes || ' ' || heart_notes || ' ' || base_notes || ' ' || accords), $1) > 0
        ORDER BY lower(name), lower(brand)`, [query]);
      return send(res, 200, result.rows);
    }
    if (req.method === 'POST' && pathname === '/api/perfumes') return writePerfume(req, res);
    const perfumeMatch = pathname.match(/^\/api\/perfumes\/([0-9a-f-]+)$/i);
    if (perfumeMatch && req.method === 'PUT') return writePerfume(req, res, perfumeMatch[1]);
    if (perfumeMatch && req.method === 'DELETE') {
      const result = await pool.query('DELETE FROM perfumes WHERE id=$1 RETURNING id', [perfumeMatch[1]]);
      return send(res, result.rowCount ? 200 : 404, result.rowCount ? { ok: true } : { error: 'Parfum introuvable.' });
    }
    if (req.method === 'POST' && pathname === '/api/projects') return writeProject(req, res);
    const advanceMatch = pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/advance$/i);
    if (advanceMatch && req.method === 'POST') {
      const projectId = advanceMatch[1]; const data = await bodyOf(req);
      if (!stages.has(data.stage)) return send(res, 400, { error: 'Étape non reconnue.' });
      const client = await pool.connect();
      try {
        const result = await client.query('SELECT stage FROM projects WHERE id=$1', [projectId]);
        if (!result.rowCount) return send(res, 404, { error: 'Projet introuvable.' });
        if (!(transitions[result.rows[0].stage] || []).includes(data.stage)) return send(res, 409, { error: 'Cette étape ne suit pas l’étape actuelle.' });
        await client.query('UPDATE projects SET stage=$1, updated_at=now() WHERE id=$2', [data.stage, projectId]);
        const project = await pool.query(`${projectSelect} WHERE p.id=$1`, [projectId]);
        return send(res, 200, project.rows[0]);
      } finally { client.release(); }
    }
    const restartMatch = pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/restart$/i);
    if (restartMatch && req.method === 'POST') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const exists = await client.query('SELECT id FROM projects WHERE id=$1', [restartMatch[1]]);
        if (!exists.rowCount) { await client.query('ROLLBACK'); return send(res, 404, { error: 'Projet introuvable.' }); }
        await client.query("UPDATE projects SET stage='selection', updated_at=now() WHERE id=$1", [restartMatch[1]]);
        const note = cleanString((await bodyOf(req)).note, 10000);
        if (note) await client.query('INSERT INTO project_notes(project_id, body, show_on_dashboard) VALUES ($1,$2,false)', [restartMatch[1], note]);
        await client.query('COMMIT');
        const result = await pool.query(`${projectSelect} WHERE p.id=$1`, [restartMatch[1]]);
        return send(res, 200, result.rows[0]);
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    const projectReferencesMatch = pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/references$/i);
    if (projectReferencesMatch && req.method === 'PUT') {
      const projectId = projectReferencesMatch[1]; const data = await bodyOf(req);
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const exists = await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
        if (!exists.rowCount) { await client.query('ROLLBACK'); return send(res, 404, { error: 'Projet introuvable.' }); }
        const refs = await resolveIds(client, 'product_references', data.references);
        await client.query('DELETE FROM project_references WHERE project_id=$1', [projectId]);
        for (const referenceId of refs) await client.query('INSERT INTO project_references(project_id, reference_id) VALUES ($1,$2)', [projectId, referenceId]);
        await client.query('UPDATE projects SET updated_at=now() WHERE id=$1', [projectId]);
        await client.query('COMMIT');
        const project = await pool.query(`${projectSelect} WHERE p.id=$1`, [projectId]);
        return send(res, 200, project.rows[0]);
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    const projectMatch = pathname.match(/^\/api\/projects\/([0-9a-f-]+)$/i);
    if (projectMatch && req.method === 'PUT') return writeProject(req, res, projectMatch[1]);
    if (projectMatch && req.method === 'DELETE') {
      const result = await pool.query('DELETE FROM projects WHERE id=$1 RETURNING id', [projectMatch[1]]);
      return send(res, result.rowCount ? 200 : 404, result.rowCount ? { ok: true } : { error: 'Projet introuvable.' });
    }
    const notesMatch = pathname.match(/^\/api\/projects\/([0-9a-f-]+)\/notes$/i);
    if (notesMatch && req.method === 'GET') {
      const result = await pool.query('SELECT id, body, show_on_dashboard, created_at FROM project_notes WHERE project_id=$1 ORDER BY created_at DESC', [notesMatch[1]]);
      return send(res, 200, result.rows);
    }
    if (notesMatch && req.method === 'POST') {
      const data = await bodyOf(req);
      const note = cleanString(data.body, 10000);
      if (!note) return send(res, 400, { error: 'La note ne peut pas être vide.' });
      const result = await pool.query(
        `INSERT INTO project_notes(project_id, body, show_on_dashboard) VALUES ($1,$2,$3)
         RETURNING id, body, show_on_dashboard, created_at`,
        [notesMatch[1], note, Boolean(data.show_on_dashboard)]);
      await pool.query('UPDATE projects SET updated_at=now() WHERE id=$1', [notesMatch[1]]);
      return send(res, 201, result.rows[0]);
    }
    if (req.method === 'GET' && pathname === '/api/participants') {
      const result = await pool.query('SELECT x.id, x.name, x.organization, x.role, (SELECT count(*)::int FROM project_participants pp WHERE pp.participant_id=x.id) AS project_count FROM participants x ORDER BY x.role, lower(x.name)');
      return send(res, 200, result.rows);
    }
    if (req.method === 'GET' && pathname === '/api/references') {
      const result = await pool.query('SELECT x.id, x.label, x.details, (SELECT count(*)::int FROM project_references pr WHERE pr.reference_id=x.id) AS project_count FROM product_references x ORDER BY lower(x.label)');
      return send(res, 200, result.rows);
    }
    const personDelete = pathname.match(/^\/api\/participants\/([0-9a-f-]+)$/i);
    if (personDelete && req.method === 'DELETE') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const detached = await client.query('DELETE FROM project_participants WHERE participant_id=$1', [personDelete[1]]);
        const deleted = await client.query('DELETE FROM participants WHERE id=$1 RETURNING id', [personDelete[1]]);
        await client.query('COMMIT');
        return send(res, deleted.rowCount ? 200 : 404, deleted.rowCount ? { ok: true, project_count: detached.rowCount } : { error: 'Intervenant introuvable.' });
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    const referenceDelete = pathname.match(/^\/api\/references\/([0-9a-f-]+)$/i);
    if (referenceDelete && req.method === 'DELETE') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const detached = await client.query('DELETE FROM project_references WHERE reference_id=$1', [referenceDelete[1]]);
        const deleted = await client.query('DELETE FROM product_references WHERE id=$1 RETURNING id', [referenceDelete[1]]);
        await client.query('COMMIT');
        return send(res, deleted.rowCount ? 200 : 404, deleted.rowCount ? { ok: true, project_count: detached.rowCount } : { error: 'Référence introuvable.' });
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    return send(res, 404, { error: 'Route inconnue.' });
  }

  const filePath = pathname === '/' ? path.join(root, 'index.html') : path.resolve(root, `.${pathname}`);
  if (!filePath.startsWith(root + path.sep) && filePath !== path.join(root, 'index.html')) return send(res, 403, 'Interdit', 'text/plain; charset=utf-8');
  try {
    await stat(filePath);
    const content = await readFile(filePath);
    const type = filePath.endsWith('.css') ? 'text/css; charset=utf-8' : filePath.endsWith('.js') ? 'text/javascript; charset=utf-8' : filePath.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8';
    return send(res, 200, content, type);
  } catch {
    return send(res, 404, 'Introuvable', 'text/plain; charset=utf-8');
  }
}

const server = http.createServer((req, res) => {
  route(req, res).catch(error => {
    console.error(error);
    if (!res.headersSent) send(res, 500, { error: 'Une erreur est survenue.', detail: error.message });
  });
});
server.on('error', error => {
  if (error.code === 'EADDRINUSE') console.error('Le port local de l’application est déjà utilisé. Fermez une autre fenêtre de lancement puis réessayez.');
  else console.error(error.message);
  shutdown(1);
});

function openBrowser() {
  if (process.env.PARFUM_OPEN_BROWSER === '0') return;
  const address = `http://127.0.0.1:${port}`;
  const command = process.platform === 'win32' ? 'cmd.exe' : 'open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', address] : [address];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

let shutdownPromise;
async function shutdown(exitCode = 0) {
  if (shutdownPromise) return shutdownPromise;
  process.exitCode = exitCode;
  shutdownPromise = (async () => {
    if (server.listening) await new Promise(resolve => server.close(() => resolve()));
    if (pool) await pool.end().catch(() => {});
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
    process.off('SIGHUP', handleSignal);
  })();
  return shutdownPromise;
}

async function start() {
  try {
    server.listen(port, '127.0.0.1', () => {
      console.log(`Parfum projets est prêt : http://127.0.0.1:${port}`);
      openBrowser();
    });
  } catch (error) {
    console.error('Le démarrage de Parfum projets a échoué.');
    console.error(error.message);
    console.error('Fermez cette fenêtre puis réessayez.');
    await shutdown(1);
  }
}

function handleSignal() { void shutdown(0); }
process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);
process.on('SIGHUP', handleSignal);
start();
