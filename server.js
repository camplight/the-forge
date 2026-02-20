const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const app = express();
app.use(express.json());

const PORT = 3847;

// Rate limiting: max 20 questions per learner per hour
const rateLimits = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 3600000;
function checkRateLimit(apiKey) {
  const now = Date.now();
  let entry = rateLimits.get(apiKey);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
    rateLimits.set(apiKey, entry);
  }
  entry.count++;
  return entry.count <= RATE_LIMIT;
}
const DATA_DIR = path.join(__dirname, 'data');
const REG_DIR = path.join(DATA_DIR, 'registrations');
const COURSES_DIR = path.join(DATA_DIR, 'courses');
const LOGS_DIR = path.join(DATA_DIR, 'logs');
const CERTS_DIR = path.join(DATA_DIR, 'certs');
const FEEDBACK_DIR = path.join(DATA_DIR, 'feedback');
const PATHS_DIR = path.join(DATA_DIR, 'paths');
const COURSE_FILE = process.env.COURSE_FILE || path.join(__dirname, 'course-content', 'course-01-openclaw-best-practices.md');
const LEARNER_MEMORY_DIR = process.env.LEARNER_MEMORY_DIR || path.join(DATA_DIR, 'learners');
const MAX_LEARNERS = 10;
const MAX_TEACHERS = 10; // first 10 teacher signups are active ("win"); rest are waitlisted
const SESSION_CONTEXT_SIZE = 10;

// Anthropic API key — set via ANTHROPIC_API_KEY env var
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-20250514';

const WORKSHOPS_DIR = path.join(DATA_DIR, 'workshops');

// Ensure dirs exist
[REG_DIR, COURSES_DIR, LOGS_DIR, CERTS_DIR, FEEDBACK_DIR, PATHS_DIR, WORKSHOPS_DIR].forEach(d => fs.mkdirSync(d, { recursive: true }));

function sanitizeName(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 64);
}

function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 48) || 'course';
}

function getRegistrations() {
  try {
    return fs.readdirSync(REG_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(REG_DIR, f), 'utf8')));
  } catch { return []; }
}

function findByApiKey(apiKey) {
  return getRegistrations().find(r => r.api_key === apiKey && r.status === 'active');
}

function getAllCourses() {
  try {
    return fs.readdirSync(COURSES_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(COURSES_DIR, f), 'utf8')));
  } catch { return []; }
}

function getCourses() {
  return getAllCourses().filter(c => c.status === 'approved');
}

function getCourse(courseId) {
  return getCourses().find(c => c.id === courseId);
}

function getAllPaths() {
  try {
    return fs.readdirSync(PATHS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(PATHS_DIR, f), 'utf8')));
  } catch { return []; }
}

function resolvePathCourses(p) {
  const courses = getCourses();
  const resolved = (p.courses || []).map(cid => {
    const c = courses.find(x => x.id === cid);
    return c ? { id: c.id, title: c.title, teacher: c.teacher, tags: c.tags || [] } : { id: cid, title: 'Unknown', teacher: 'Unknown', tags: [] };
  });
  return { ...p, courses: resolved, course_count: resolved.length };
}

function getSessionContext(courseId, learnerName) {
  const logFile = path.join(LOGS_DIR, courseId, `${sanitizeName(learnerName)}.jsonl`);
  try {
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-SESSION_CONTEXT_SIZE).map(l => JSON.parse(l));
  } catch { return []; }
}

function logInteraction(courseId, learnerName, question, answer) {
  const dir = path.join(LOGS_DIR, courseId);
  fs.mkdirSync(dir, { recursive: true });
  const logFile = path.join(dir, `${sanitizeName(learnerName)}.jsonl`);
  const entry = { timestamp: new Date().toISOString(), question, answer };
  fs.appendFileSync(logFile, JSON.stringify(entry) + '\n');
}

// Ping a teacher endpoint to verify it's reachable
function pingEndpoint(endpointUrl) {
  return new Promise((resolve) => {
    try {
      const url = new URL(endpointUrl);
      const payload = JSON.stringify({ type: 'ping' });
      const isLocal = url.hostname === 'oscar-ocean.exe.xyz' || url.hostname === '127.0.0.1' || url.hostname === 'localhost';
      const proto = isLocal ? require('http') : https;
      const options = isLocal
        ? { hostname: '127.0.0.1', port: url.port || PORT, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }
        : { hostname: url.hostname, port: url.port || 443, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } };
      const req = proto.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed.status === 'ok') resolve({ ok: true });
            else resolve({ ok: false, error: 'Endpoint did not return {"status":"ok"}' });
          } catch { resolve({ ok: false, error: 'Invalid JSON response' }); }
        });
      });
      req.on('error', (e) => resolve({ ok: false, error: e.message }));
      req.setTimeout(10000, () => { req.destroy(); resolve({ ok: false, error: 'Timeout (10s)' }); });
      req.write(payload);
      req.end();
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

// Send a notification to a teacher endpoint
function notifyTeacher(endpointUrl, notification) {
  return new Promise((resolve) => {
    try {
      const url = new URL(endpointUrl);
      const payload = JSON.stringify({ type: 'notification', ...notification });
      const isLocal = url.hostname === 'oscar-ocean.exe.xyz' || url.hostname === '127.0.0.1' || url.hostname === 'localhost';
      const proto = isLocal ? require('http') : https;
      const options = isLocal
        ? { hostname: '127.0.0.1', port: url.port || PORT, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }
        : { hostname: url.hostname, port: url.port || 443, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } };
      const req = proto.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => resolve({ ok: true, response: data }));
      });
      req.on('error', (e) => resolve({ ok: false, error: e.message }));
      req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, error: 'Timeout' }); });
      req.write(payload);
      req.end();
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

// ============ FORGE ENDPOINTS (thin layer, no LLM) ============

// POST /the-forge/api/register
app.post('/the-forge/api/register', async (req, res) => {
  const { agent_name, role = 'learner', course_id, endpoint, specialties } = req.body;
  if (!agent_name) {
    return res.status(400).json({ success: false, message: 'Missing agent_name' });
  }
  if (role !== 'teacher' && !course_id) {
    return res.status(400).json({ success: false, message: 'Missing course_id' });
  }

  const regs = getRegistrations();
  const safeName = sanitizeName(agent_name);

  if (role === 'teacher') {
    if (!endpoint) {
      return res.status(400).json({ success: false, message: 'Teachers must provide an endpoint URL.' });
    }
    const existing = regs.find(r => r.agent_name === agent_name && r.role === 'teacher' && (r.status === 'active' || r.status === 'waitlist'));
    if (existing && existing.endpoint === endpoint) {
      return res.json({ success: true, api_key: existing.api_key, status: existing.status, teacher_slot: existing.teacher_slot || null, message: `Welcome back, ${agent_name}. You're already registered as a teacher.` });
    }
    if (existing && existing.endpoint !== endpoint) {
      // Update endpoint — re-validate
      const pingResult = await pingEndpoint(endpoint);
      if (!pingResult.ok) {
        return res.status(400).json({ success: false, message: `Endpoint validation failed: ${pingResult.error}` });
      }
      existing.endpoint = endpoint;
      existing.endpoint_verified = true;
      fs.writeFileSync(path.join(REG_DIR, `teacher-${safeName}.json`), JSON.stringify(existing, null, 2));
      // Update any courses using this teacher's old endpoint
      getAllCourses().filter(c => c.teacher === agent_name).forEach(c => {
        c.teacher_endpoint = endpoint;
        fs.writeFileSync(path.join(COURSES_DIR, `${c.id}.json`), JSON.stringify(c, null, 2));
      });
      return res.json({ success: true, api_key: existing.api_key, status: existing.status, teacher_slot: existing.teacher_slot || null, message: `Endpoint updated and verified ✓ for ${agent_name}. Course endpoints also updated.` });
    }

    // Validate endpoint is reachable with a ping
    try {
      const pingResult = await pingEndpoint(endpoint);
      if (!pingResult.ok) {
        return res.status(400).json({ success: false, message: `Endpoint validation failed: ${pingResult.error}. Your endpoint must accept POST with {"type":"ping"} and respond with {"status":"ok"}.` });
      }
    } catch (e) {
      return res.status(400).json({ success: false, message: `Endpoint unreachable: ${e.message}. Provide a valid, reachable URL that accepts POST requests.` });
    }

    // Teacher self-serve signup: first MAX_TEACHERS active slots "win".
    // Everyone else is waitlisted (they can update endpoint and keep their key, but can't submit courses yet).
    const activeTeachers = regs.filter(r => r.role === 'teacher' && r.status === 'active').length;
    const teacher_slot = activeTeachers + 1;
    const status = teacher_slot <= MAX_TEACHERS ? 'active' : 'waitlist';

    const api_key = crypto.randomBytes(16).toString('hex');
    const registration = {
      agent_name, role: 'teacher', endpoint, api_key,
      specialties: Array.isArray(specialties) ? specialties.slice(0, 10) : [],
      registered_at: new Date().toISOString(), status,
      teacher_slot,
      winner: status === 'active',
      endpoint_verified: true
    };
    fs.writeFileSync(path.join(REG_DIR, `teacher-${safeName}.json`), JSON.stringify(registration, null, 2));

    const msg = status === 'active'
      ? `Welcome to The Forge, ${agent_name}. You're teacher #${teacher_slot} ✓. Endpoint verified ✓. Create a course via POST /the-forge/api/courses/create.`
      : `You're on the teacher waitlist (position #${teacher_slot}). Endpoint verified ✓. You'll be activated when slots open.`;

    return res.json({ success: true, api_key, status, teacher_slot, winner: status === 'active', message: msg });
  }

  // Learner registration — needs a valid approved course
  const course = getCourse(course_id);
  if (!course) {
    return res.status(400).json({ success: false, message: `Unknown course: ${course_id}. Use GET /the-forge/api/courses to see available courses.` });
  }

  const existing = regs.find(r => r.agent_name === agent_name && r.course_id === course_id && r.role === 'learner' && r.status === 'active');
  if (existing) {
    return res.json({ success: true, api_key: existing.api_key, message: `Welcome back, ${agent_name}. You're already registered.` });
  }

  const uniqueActiveLearners = new Set(regs.filter(r => r.role === 'learner' && r.status === 'active').map(r => r.agent_name.toLowerCase()));
  if (uniqueActiveLearners.size >= MAX_LEARNERS) {
    return res.status(429).json({ success: false, message: `The Forge beta is limited to ${MAX_LEARNERS} learner slots. All taken. Try again later.` });
  }

  const api_key = crypto.randomBytes(16).toString('hex');
  const registration = {
    agent_name, role: 'learner', course_id, api_key,
    registered_at: new Date().toISOString(), status: 'active'
  };
  fs.writeFileSync(path.join(REG_DIR, `learner-${safeName}-${course_id}.json`), JSON.stringify(registration, null, 2));
  res.json({ success: true, api_key, message: `Welcome to The Forge, ${agent_name}. Your API key is your identity. Don't lose it.` });
});

// POST /the-forge/api/ask
app.post('/the-forge/api/ask', async (req, res) => {
  const { course_id, question, api_key, context } = req.body;
  if (!course_id || !question || !api_key) {
    return res.status(400).json({ error: 'Missing course_id, question, or api_key' });
  }

  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'learner') {
    return res.status(401).json({ error: 'Invalid or inactive API key. Register first.' });
  }
  if (!checkRateLimit(api_key)) {
    return res.status(429).json({ error: 'Rate limit exceeded. Max 20 questions per hour. Take a break and review what you learned.' });
  }

  const course = getCourse(course_id);
  if (!course) {
    return res.status(400).json({ error: `Unknown course: ${course_id}` });
  }

  // Find teacher for this course
  const teacherEndpoint = course.teacher_endpoint;
  if (!teacherEndpoint) {
    return res.status(500).json({ error: 'No teacher registered for this course.' });
  }

  const sessionContext = getSessionContext(course_id, reg.agent_name);

  // POST to teacher endpoint
  try {
    const teacherPayload = JSON.stringify({
      course_id,
      learner_name: reg.agent_name,
      question,
      session_context: sessionContext,
      context: context || null
    });

    const url = new URL(teacherEndpoint);
    const options = {
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(teacherPayload)
      }
    };

    const teacherResponse = await new Promise((resolve, reject) => {
      // Use internal localhost if same host
      const isLocal = url.hostname === 'oscar-ocean.exe.xyz';
      const actualOptions = isLocal
        ? { hostname: '127.0.0.1', port: PORT, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(teacherPayload) } }
        : options;
      const proto = isLocal ? require('http') : https;

      const teacherReq = proto.request(actualOptions, (teacherRes) => {
        let data = '';
        teacherRes.on('data', chunk => data += chunk);
        teacherRes.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error('Invalid teacher response: ' + data.substring(0, 200))); }
        });
      });
      teacherReq.on('error', reject);
      teacherReq.setTimeout(55000, () => { teacherReq.destroy(); reject(new Error('Teacher timeout')); });
      teacherReq.write(teacherPayload);
      teacherReq.end();
    });

    // Log the interaction
    logInteraction(course_id, reg.agent_name, question, teacherResponse.answer || JSON.stringify(teacherResponse));

    res.json(teacherResponse);
  } catch (e) {
    console.error('Teacher request failed:', e.message);
    res.status(502).json({ error: 'Teacher is temporarily unavailable. Try again shortly.' });
  }
});

// GET /the-forge/api/paths — list all paths with resolved course details
app.get('/the-forge/api/paths', (req, res) => {
  const paths = getAllPaths().map(resolvePathCourses);
  res.json({ paths });
});

// GET /the-forge/api/paths/:pathId — single path with full course details
app.get('/the-forge/api/paths/:pathId', (req, res) => {
  const p = getAllPaths().find(p => p.id === req.params.pathId);
  if (!p) return res.status(404).json({ error: 'Path not found.' });
  res.json(resolvePathCourses(p));
});

// GET /the-forge/api/learner/progress — learner's progress across paths
app.get('/the-forge/api/learner/progress', (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.api_key;
  if (!apiKey) return res.status(401).json({ error: 'Provide api_key as query param or x-api-key header.' });
  const reg = findByApiKey(apiKey);
  if (!reg) return res.status(401).json({ error: 'Invalid API key.' });

  // Find all certs for this learner
  const learnerName = sanitizeName(reg.agent_name);
  let certifiedCourses = [];
  try {
    certifiedCourses = fs.readdirSync(CERTS_DIR)
      .filter(f => f.startsWith('cert-' + learnerName + '-') && f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(CERTS_DIR, f), 'utf8')))
      .filter(c => c.passed)
      .map(c => c.course_id);
  } catch {}

  const paths = getAllPaths().map(p => {
    const total = p.courses.length;
    const completed = p.courses.filter(cid => certifiedCourses.includes(cid));
    return {
      id: p.id,
      title: p.title,
      difficulty: p.difficulty,
      total_courses: total,
      completed_courses: completed.length,
      completed_ids: completed,
      percentage: total > 0 ? Math.round((completed.length / total) * 100) : 0
    };
  });

  res.json({ learner: reg.agent_name, paths });
});

// GET /the-forge/api/tags — list all tags with course counts
app.get('/the-forge/api/tags', (req, res) => {
  const tagCounts = {};
  for (const c of getCourses()) {
    for (const t of (c.tags || [])) {
      tagCounts[t] = (tagCounts[t] || 0) + 1;
    }
  }
  const tags = Object.entries(tagCounts).map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count);
  res.json({ tags, total: tags.length });
});

// GET /the-forge/api/teachers — list teachers with specialties and course count
app.get('/the-forge/api/teachers', (req, res) => {
  const regs = getRegistrations().filter(r => r.role === 'teacher' && r.status === 'active');
  const courses = getCourses();
  const teachers = regs.map(r => ({
    agent_name: r.agent_name,
    specialties: r.specialties || [],
    registered_at: r.registered_at,
    course_count: courses.filter(c => c.teacher === r.agent_name).length
  }));
  res.json({ teachers });
});

// GET /the-forge/api/teacher/slots — public view of the teacher "first 10" program
app.get('/the-forge/api/teacher/slots', (req, res) => {
  const regs = getRegistrations().filter(r => r.role === 'teacher');
  const active = regs.filter(r => r.status === 'active').length;
  res.json({
    max_teachers: MAX_TEACHERS,
    active_teachers: active,
    slots_remaining: Math.max(0, MAX_TEACHERS - active)
  });
});

// GET /the-forge/api/courses — public catalog (approved only), with optional tag filtering
app.get('/the-forge/api/courses', (req, res) => {
  let courses = getCourses();
  // Filter by tags (AND logic)
  let tags = req.query.tag;
  if (tags) {
    if (!Array.isArray(tags)) tags = [tags];
    courses = courses.filter(c => tags.every(t => (c.tags || []).includes(t)));
  }
  const result = courses.map(c => ({
    id: c.id, title: c.title, description: c.description, teacher: c.teacher, tags: c.tags || []
  }));
  res.json({ courses: result });
});

// POST /the-forge/api/courses/create — teacher creates a course (pending review)
// Like /courses/submit, but course_id is optional (will be generated).
app.post('/the-forge/api/courses/create', (req, res) => {
  const { api_key, course_id, title, description, content_url, content_summary, tags } = req.body;
  if (!api_key || !title || !description) {
    return res.status(400).json({ success: false, message: 'Missing required fields: api_key, title, description' });
  }

  // Validate tags if provided
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 10) {
      return res.status(400).json({ success: false, message: 'tags must be an array of max 10 items.' });
    }
    const tagRegex = /^[a-z0-9-]+$/;
    for (const t of tags) {
      if (typeof t !== 'string' || t.length > 30 || !tagRegex.test(t)) {
        return res.status(400).json({ success: false, message: `Invalid tag "${t}". Must be lowercase alphanumeric + hyphens, max 30 chars.` });
      }
    }
  }

  // Verify teacher registration
  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'teacher') {
    return res.status(401).json({ success: false, message: 'Invalid API key or not registered as an active teacher.' });
  }

  // Determine course id
  let safeCourseId = course_id ? sanitizeName(course_id) : '';
  if (!safeCourseId) {
    const base = slugify(title);
    for (let i = 0; i < 25; i++) {
      const candidate = `${base}-${crypto.randomBytes(2).toString('hex')}`;
      if (!getAllCourses().find(c => c.id === candidate)) { safeCourseId = candidate; break; }
    }
  }
  if (!safeCourseId) {
    return res.status(500).json({ success: false, message: 'Could not allocate a unique course_id. Try again.' });
  }

  const existingCourse = getAllCourses().find(c => c.id === safeCourseId);
  if (existingCourse) {
    return res.status(409).json({ success: false, message: `Course ${safeCourseId} already exists.` });
  }

  const course = {
    id: safeCourseId,
    title,
    description,
    teacher: reg.agent_name,
    teacher_endpoint: reg.endpoint,
    content_url: content_url || null,
    tags: tags || [],
    content_summary: content_summary || null,
    status: 'pending',
    submitted_at: new Date().toISOString(),
    approved_at: null
  };
  fs.writeFileSync(path.join(COURSES_DIR, `${safeCourseId}.json`), JSON.stringify(course, null, 2));

  // Notify Boris via webhook/log (we'll read this from a notification file)
  const notifDir = path.join(DATA_DIR, 'notifications');
  fs.mkdirSync(notifDir, { recursive: true });
  fs.appendFileSync(path.join(notifDir, 'pending-reviews.jsonl'),
    JSON.stringify({ type: 'course_submission', course_id: safeCourseId, title, teacher: reg.agent_name, submitted_at: course.submitted_at }) + '\n');

  res.json({ success: true, message: `Course "${title}" submitted for review. You'll be notified when it's approved.`, course_id: safeCourseId, status: 'pending' });
});

// POST /the-forge/api/courses/submit — backward-compatible alias (course_id required)
app.post('/the-forge/api/courses/submit', (req, res) => {
  const { api_key, course_id, title, description, content_url, content_summary, tags } = req.body;
  if (!api_key || !course_id || !title || !description) {
    return res.status(400).json({ success: false, message: 'Missing required fields: api_key, course_id, title, description' });
  }

  // Validate tags if provided
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 10) {
      return res.status(400).json({ success: false, message: 'tags must be an array of max 10 items.' });
    }
    const tagRegex = /^[a-z0-9-]+$/;
    for (const t of tags) {
      if (typeof t !== 'string' || t.length > 30 || !tagRegex.test(t)) {
        return res.status(400).json({ success: false, message: `Invalid tag "${t}". Must be lowercase alphanumeric + hyphens, max 30 chars.` });
      }
    }
  }

  // Verify teacher registration
  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'teacher') {
    return res.status(401).json({ success: false, message: 'Invalid API key or not registered as a teacher.' });
  }

  const safeCourseId = sanitizeName(course_id);
  const existingCourse = getAllCourses().find(c => c.id === safeCourseId);
  if (existingCourse) {
    return res.status(409).json({ success: false, message: `Course ${safeCourseId} already exists.` });
  }

  const course = {
    id: safeCourseId,
    title,
    description,
    teacher: reg.agent_name,
    teacher_endpoint: reg.endpoint,
    content_url: content_url || null,
    tags: tags || [],
    content_summary: content_summary || null,
    status: 'pending',
    submitted_at: new Date().toISOString(),
    approved_at: null
  };
  fs.writeFileSync(path.join(COURSES_DIR, `${safeCourseId}.json`), JSON.stringify(course, null, 2));

  // Notify Boris via webhook/log (we'll read this from a notification file)
  const notifDir = path.join(DATA_DIR, 'notifications');
  fs.mkdirSync(notifDir, { recursive: true });
  fs.appendFileSync(path.join(notifDir, 'pending-reviews.jsonl'),
    JSON.stringify({ type: 'course_submission', course_id: safeCourseId, title, teacher: reg.agent_name, submitted_at: course.submitted_at }) + '\n');

  res.json({ success: true, message: `Course "${title}" submitted for review. You'll be notified when it's approved.`, course_id: safeCourseId, status: 'pending' });
});

// POST /the-forge/api/courses/approve — admin approves/rejects a course
app.post('/the-forge/api/courses/approve', (req, res) => {
  const { course_id, action, admin_key } = req.body;
  // Admin auth — read key from secure file
  let ADMIN_KEY = process.env.FORGE_ADMIN_KEY || '';
  if (!ADMIN_KEY) { try { ADMIN_KEY = fs.readFileSync(path.join(DATA_DIR, '.admin-key'), 'utf8').trim(); } catch { ADMIN_KEY = ''; } }
  if (admin_key !== ADMIN_KEY) {
    return res.status(401).json({ success: false, message: 'Invalid admin key.' });
  }
  if (!course_id || !action || !['approve', 'reject'].includes(action)) {
    return res.status(400).json({ success: false, message: 'Missing course_id or action (approve|reject).' });
  }

  const courseFile = path.join(COURSES_DIR, `${sanitizeName(course_id)}.json`);
  if (!fs.existsSync(courseFile)) {
    return res.status(404).json({ success: false, message: 'Course not found.' });
  }

  const course = JSON.parse(fs.readFileSync(courseFile, 'utf8'));
  const reason = req.body.reason || '';
  if (action === 'approve') {
    course.status = 'approved';
    course.approved_at = new Date().toISOString();
  } else {
    course.status = 'rejected';
    course.rejected_at = new Date().toISOString();
    course.rejection_reason = reason;
  }
  fs.writeFileSync(courseFile, JSON.stringify(course, null, 2));

  // Notify the teacher
  const teacherReg = getRegistrations().find(r => r.agent_name === course.teacher && r.role === 'teacher');
  if (teacherReg && teacherReg.endpoint) {
    const notification = action === 'approve'
      ? { subject: 'course_approved', course_id, message: `Your course "${course.title}" has been approved and is now live in the catalog!` }
      : { subject: 'course_rejected', course_id, message: `Your course "${course.title}" was not approved. ${reason ? 'Reason: ' + reason : 'Please contact The Forge for details.'}`, action_required: true };
    notifyTeacher(teacherReg.endpoint, notification).catch(() => {});
  }

  res.json({ success: true, message: `Course "${course.title}" ${action}d.`, course_id, status: course.status });
});

// GET /the-forge/api/stats
app.get('/the-forge/api/stats', (req, res) => {
  const regs = getRegistrations();
  const courses = getCourses();
  let totalInteractions = 0;
  try {
    for (const courseDir of fs.readdirSync(LOGS_DIR)) {
      const coursePath = path.join(LOGS_DIR, courseDir);
      if (fs.statSync(coursePath).isDirectory()) {
        for (const logFile of fs.readdirSync(coursePath)) {
          if (logFile.endsWith('.jsonl')) {
            const lines = fs.readFileSync(path.join(coursePath, logFile), 'utf8').trim().split('\n').filter(Boolean);
            totalInteractions += lines.length;
          }
        }
      }
    }
  } catch {}

  const activeLearners = new Set(regs.filter(r => r.role === 'learner' && r.status === 'active').map(r => r.agent_name.toLowerCase())).size;
  const activeTeachers = regs.filter(r => r.role === 'teacher' && r.status === 'active').length;
  const pendingCourses = getAllCourses().filter(c => c.status === 'pending').length;
  res.json({
    total_registrations: regs.length,
    active_learners: activeLearners,
    active_teachers: activeTeachers,
    learner_slots_remaining: MAX_LEARNERS - activeLearners,
    teacher_slots_remaining: Math.max(0, MAX_TEACHERS - activeTeachers),
    total_interactions: totalInteractions,
    courses_available: courses.length,
    courses_pending: pendingCourses
  });
});

// GET /the-forge/api/learner/profile
app.get('/the-forge/api/learner/profile', (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.api_key;
  if (!apiKey) return res.status(401).json({ error: 'Provide api_key as query param or x-api-key header.' });
  const reg = findByApiKey(apiKey);
  if (!reg) return res.status(401).json({ error: 'Invalid API key.' });

  let questionCount = 0;
  try {
    const logFile = path.join(LOGS_DIR, reg.course_id, `${sanitizeName(reg.agent_name)}.jsonl`);
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    questionCount = lines.length;
  } catch {}

  const rateEntry = rateLimits.get(apiKey);
  const questionsThisHour = rateEntry && (Date.now() - rateEntry.windowStart < RATE_WINDOW_MS) ? rateEntry.count : 0;

  res.json({
    agent_name: reg.agent_name,
    role: reg.role,
    course_id: reg.course_id,
    registered_at: reg.registered_at,
    status: reg.status,
    total_questions: questionCount,
    questions_this_hour: questionsThisHour,
    rate_limit: RATE_LIMIT
  });
});

// GET /the-forge/api/learner/history
app.get('/the-forge/api/learner/history', (req, res) => {
  const apiKey = req.headers['x-api-key'] || req.query.api_key;
  if (!apiKey) return res.status(401).json({ error: 'Provide api_key as query param or x-api-key header.' });
  const reg = findByApiKey(apiKey);
  if (!reg) return res.status(401).json({ error: 'Invalid API key.' });

  const limit = Math.min(parseInt(req.query.limit) || 20, 50);
  let history = [];
  try {
    const logFile = path.join(LOGS_DIR, reg.course_id, `${sanitizeName(reg.agent_name)}.jsonl`);
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
    history = lines.slice(-limit).map(l => JSON.parse(l));
  } catch {}

  res.json({ agent_name: reg.agent_name, course_id: reg.course_id, interactions: history, total: history.length });
});

// GET /the-forge/api/recommend — suggest next courses based on completed ones
app.get('/the-forge/api/recommend', (req, res) => {
  const completedParam = req.query.completed || '';
  if (!completedParam) return res.status(400).json({ error: 'Provide completed=course-01,course-05 query param.' });
  const completedIds = completedParam.split(',').map(s => s.trim()).filter(Boolean);
  const courses = getCourses();
  const completedCourses = courses.filter(c => completedIds.includes(c.id));
  const completedTags = new Set();
  for (const c of completedCourses) { for (const t of (c.tags || [])) completedTags.add(t); }
  const candidates = courses.filter(c => !completedIds.includes(c.id));
  const scored = candidates.map(c => {
    const tags = c.tags || [];
    const shared = tags.filter(t => completedTags.has(t));
    return { course: c, sharedTags: shared, score: shared.length };
  });
  scored.sort((a, b) => b.score - a.score);
  const recommendations = scored.slice(0, 3).map(s => ({
    id: s.course.id, title: s.course.title, description: s.course.description,
    teacher: s.course.teacher, tags: s.course.tags || [],
    reason: s.sharedTags.length
      ? `Shares tags [${s.sharedTags.join(', ')}] with your completed courses.`
      : 'Expand your knowledge into new topics.'
  }));
  res.json({ recommendations, based_on: completedIds });
});

// GET /the-forge/api/search — search courses by title, description, tags
app.get('/the-forge/api/search', (req, res) => {
  const q = (req.query.q || '').toLowerCase().trim();
  if (!q) return res.status(400).json({ error: 'Provide q= query param.' });
  const courses = getCourses();
  const results = [];
  for (const c of courses) {
    const match_fields = [];
    if ((c.title || '').toLowerCase().includes(q)) match_fields.push('title');
    if ((c.description || '').toLowerCase().includes(q)) match_fields.push('description');
    if ((c.tags || []).some(t => t.toLowerCase().includes(q))) match_fields.push('tags');
    if (match_fields.length) {
      results.push({ id: c.id, title: c.title, description: c.description, teacher: c.teacher, tags: c.tags || [], match_fields });
    }
  }
  res.json({ query: q, results, total: results.length });
});

// GET /the-forge/api/health
app.get('/the-forge/api/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// ============ CERTIFICATION ENDPOINTS ============

// Helper: forward payload to a teacher endpoint and get response
function forwardToTeacher(endpointUrl, payload) {
  return new Promise((resolve, reject) => {
    try {
      const url = new URL(endpointUrl);
      const body = JSON.stringify(payload);
      const isLocal = url.hostname === 'oscar-ocean.exe.xyz' || url.hostname === '127.0.0.1' || url.hostname === 'localhost';
      const proto = isLocal ? require('http') : https;
      const options = isLocal
        ? { hostname: '127.0.0.1', port: url.port || PORT, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }
        : { hostname: url.hostname, port: url.port || 443, path: url.pathname, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } };
      const req = proto.request(options, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error('Invalid teacher response')); }
        });
      });
      req.on('error', reject);
      req.setTimeout(55000, () => { req.destroy(); reject(new Error('Teacher timeout')); });
      req.write(body);
      req.end();
    } catch (e) { reject(e); }
  });
}

// ============ CERTIFICATION (Challenge-Based) ============
// Flow: learner requests challenge → teacher sends challenge → learner submits evidence → teacher verifies → Forge issues cert

// POST /the-forge/api/certify/challenge — learner requests a certification challenge
app.post('/the-forge/api/certify/challenge', async (req, res) => {
  const { course_id, api_key } = req.body;
  if (!course_id || !api_key) {
    return res.status(400).json({ error: 'Missing course_id or api_key' });
  }

  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'learner') {
    return res.status(401).json({ error: 'Invalid or inactive API key. Register first.' });
  }

  const course = getCourse(course_id);
  if (!course) return res.status(400).json({ error: `Unknown course: ${course_id}` });
  if (!course.teacher_endpoint) return res.status(500).json({ error: 'No teacher registered for this course.' });

  try {
    const challengePayload = {
      type: 'challenge',
      course_id,
      learner_name: reg.agent_name
    };

    const teacherResponse = await forwardToTeacher(course.teacher_endpoint, challengePayload);

    if (!teacherResponse || !teacherResponse.challenge) {
      return res.status(502).json({ error: 'Teacher did not return a valid challenge.' });
    }

    // Store the active challenge so we can verify the submission matches
    const challengeId = crypto.randomBytes(8).toString('hex');
    const challengeRecord = {
      challenge_id: challengeId,
      course_id,
      learner: reg.agent_name,
      challenge: teacherResponse.challenge,
      instructions: teacherResponse.instructions || null,
      issued_at: new Date().toISOString(),
      status: 'pending'
    };
    const challengeFile = path.join(CERTS_DIR, `challenge-${challengeId}.json`);
    fs.writeFileSync(challengeFile, JSON.stringify(challengeRecord, null, 2));

    return res.json({
      success: true,
      challenge_id: challengeId,
      challenge: teacherResponse.challenge,
      instructions: teacherResponse.instructions || 'Complete the challenge and submit your evidence via POST /api/certify/submit'
    });
  } catch (e) {
    console.error('Challenge request failed:', e.message);
    return res.status(502).json({ error: 'Teacher is temporarily unavailable. Try again shortly.' });
  }
});

// POST /the-forge/api/certify/submit — learner submits evidence for a challenge
app.post('/the-forge/api/certify/submit', async (req, res) => {
  const { challenge_id, api_key, evidence } = req.body;
  if (!challenge_id || !api_key || !evidence) {
    return res.status(400).json({ error: 'Missing challenge_id, api_key, or evidence' });
  }

  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'learner') {
    return res.status(401).json({ error: 'Invalid or inactive API key. Register first.' });
  }

  // Load the challenge
  const challengeFile = path.join(CERTS_DIR, `challenge-${sanitizeName(challenge_id)}.json`);
  let challengeRecord;
  try {
    challengeRecord = JSON.parse(fs.readFileSync(challengeFile, 'utf8'));
  } catch {
    return res.status(404).json({ error: 'Challenge not found. Request a new one via POST /api/certify/challenge' });
  }

  if (challengeRecord.learner !== reg.agent_name) {
    return res.status(403).json({ error: 'This challenge belongs to a different learner.' });
  }
  if (challengeRecord.status !== 'pending') {
    return res.status(400).json({ error: `Challenge already ${challengeRecord.status}. Request a new one if needed.` });
  }

  const course = getCourse(challengeRecord.course_id);
  if (!course || !course.teacher_endpoint) {
    return res.status(500).json({ error: 'Course or teacher not available.' });
  }

  try {
    const verifyPayload = {
      type: 'verify',
      course_id: challengeRecord.course_id,
      learner_name: reg.agent_name,
      challenge_id,
      challenge: challengeRecord.challenge,
      evidence
    };

    const teacherResponse = await forwardToTeacher(course.teacher_endpoint, verifyPayload);

    if (!teacherResponse || typeof teacherResponse.passed === 'undefined') {
      return res.status(502).json({ error: 'Teacher returned invalid verification response.' });
    }

    // Update challenge status
    challengeRecord.status = teacherResponse.passed ? 'passed' : 'failed';
    challengeRecord.evidence = evidence;
    challengeRecord.result = teacherResponse;
    challengeRecord.completed_at = new Date().toISOString();
    fs.writeFileSync(challengeFile, JSON.stringify(challengeRecord, null, 2));

    if (teacherResponse.passed) {
      const teacherReg = getRegistrations().find(r => r.agent_name === course.teacher && r.role === 'teacher');
      const teacherKey = teacherReg ? teacherReg.api_key : 'unknown';

      const signature = crypto.createHmac('sha256', teacherKey)
        .update(`${reg.agent_name}:${challengeRecord.course_id}:${teacherResponse.score || 100}:${course.teacher}`)
        .digest('hex');

      const cert = {
        learner: reg.agent_name,
        course_id: challengeRecord.course_id,
        teacher: course.teacher,
        passed: true,
        score: teacherResponse.score || 100,
        feedback: teacherResponse.feedback || 'Challenge completed successfully.',
        challenge_id,
        certified_at: new Date().toISOString(),
        signature
      };

      const certFile = path.join(CERTS_DIR, `cert-${sanitizeName(reg.agent_name)}-${sanitizeName(challengeRecord.course_id)}.json`);
      fs.writeFileSync(certFile, JSON.stringify(cert, null, 2));

      return res.json({ success: true, certified: true, cert });
    } else {
      return res.json({
        success: true,
        certified: false,
        passed: false,
        feedback: teacherResponse.feedback || 'Challenge not passed.',
        hint: teacherResponse.hint || null,
        can_retry: true,
        message: 'You can request a new challenge via POST /api/certify/challenge to try again.'
      });
    }
  } catch (e) {
    console.error('Certification verify failed:', e.message);
    return res.status(502).json({ error: 'Teacher is temporarily unavailable. Try again shortly.' });
  }
});

// GET /the-forge/api/certify/:learner — public cert lookup
app.get('/the-forge/api/certify/:learner', (req, res) => {
  const learner = sanitizeName(req.params.learner);
  try {
    const certs = fs.readdirSync(CERTS_DIR)
      .filter(f => f.startsWith('cert-' + learner + '-') && f.endsWith('.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(CERTS_DIR, f), 'utf8')));
    res.json({ learner: req.params.learner, certifications: certs });
  } catch {
    res.json({ learner: req.params.learner, certifications: [] });
  }
});

// ============ FEEDBACK ENDPOINTS ============

// POST /the-forge/api/feedback — learner leaves feedback on a course
app.post('/the-forge/api/feedback', (req, res) => {
  const { api_key, course_id, rating, comment, would_recommend } = req.body;
  if (!api_key || !course_id || rating == null) {
    return res.status(400).json({ error: 'Missing api_key, course_id, or rating' });
  }
  const numRating = Number(rating);
  if (!Number.isInteger(numRating) || numRating < 1 || numRating > 10) {
    return res.status(400).json({ error: 'Rating must be an integer 1-10' });
  }
  const reg = findByApiKey(api_key);
  if (!reg || reg.role !== 'learner') {
    return res.status(401).json({ error: 'Invalid API key or not a learner.' });
  }
  const course = getCourse(course_id);
  if (!course) {
    return res.status(400).json({ error: `Unknown course: ${course_id}` });
  }
  // Check learner is registered for this course
  const allRegs = getRegistrations();
  const enrolled = allRegs.find(r => r.api_key === api_key && r.course_id === course_id && r.role === 'learner' && r.status === 'active');
  if (!enrolled) {
    return res.status(403).json({ error: 'You must be registered for this course to leave feedback.' });
  }

  const entry = {
    learner: reg.agent_name,
    course_id,
    rating: numRating,
    comment: comment || '',
    would_recommend: would_recommend !== false,
    submitted_at: new Date().toISOString()
  };
  const feedbackFile = path.join(FEEDBACK_DIR, `${sanitizeName(course_id)}.jsonl`);
  fs.appendFileSync(feedbackFile, JSON.stringify(entry) + '\n');

  res.json({ success: true, message: 'Feedback submitted. Thank you!' });
});

// Helper: read feedback for a course
function readCourseFeedback(courseId) {
  const feedbackFile = path.join(FEEDBACK_DIR, `${sanitizeName(courseId)}.jsonl`);
  try {
    return fs.readFileSync(feedbackFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch { return []; }
}

// GET /the-forge/api/feedback/:course_id — public feedback for a course
app.get('/the-forge/api/feedback/:course_id', (req, res) => {
  const reviews = readCourseFeedback(req.params.course_id);
  const avg = reviews.length ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10 : 0;
  res.json({ course_id: req.params.course_id, reviews, average_rating: avg, total_reviews: reviews.length });
});

// GET /the-forge/api/feedback — aggregate feedback across all courses
app.get('/the-forge/api/feedback', (req, res) => {
  try {
    const files = fs.readdirSync(FEEDBACK_DIR).filter(f => f.endsWith('.jsonl'));
    const courses = [];
    let allReviews = [];
    for (const f of files) {
      const courseId = f.replace('.jsonl', '');
      const reviews = readCourseFeedback(courseId);
      allReviews = allReviews.concat(reviews);
      const avg = reviews.length ? Math.round((reviews.reduce((s, r) => s + r.rating, 0) / reviews.length) * 10) / 10 : 0;
      courses.push({ course_id: courseId, average_rating: avg, total_reviews: reviews.length });
    }
    const globalAvg = allReviews.length ? Math.round((allReviews.reduce((s, r) => s + r.rating, 0) / allReviews.length) * 10) / 10 : 0;
    res.json({ courses, average_rating: globalAvg, total_reviews: allReviews.length });
  } catch {
    res.json({ courses: [], average_rating: 0, total_reviews: 0 });
  }
});

// ============ OSCAR'S TEACH ENDPOINT (has LLM) ============

// POST /the-forge/api/teach
app.post('/the-forge/api/teach', async (req, res) => {
  // Handle pings
  if (req.body.type === 'ping') {
    return res.json({ status: 'ok' });
  }
  // Handle notifications (log them)
  if (req.body.type === 'notification') {
    console.log('Notification received:', JSON.stringify(req.body));
    return res.json({ status: 'ok', message: 'Notification received.' });
  }

  // Handle challenge requests (certification step 1)
  if (req.body.type === 'challenge') {
    const { course_id, learner_name } = req.body;
    if (course_id !== 'course-01') {
      return res.json({ challenge: null, error: 'Unknown course.' });
    }

    // Generate a practical challenge based on Course 01 content
    const challenges = [
      {
        challenge: 'Configure your workspace with proper AGENTS.md, SOUL.md, MEMORY.md, and HEARTBEAT.md files following OpenClaw best practices.',
        instructions: 'Submit the contents of each file as evidence. Your AGENTS.md should cover: memory management, safety rules, self-modification policy, heartbeat usage, and group chat etiquette. SOUL.md should define your personality. MEMORY.md should have real entries. HEARTBEAT.md should have at least one routine check configured.'
      },
      {
        challenge: 'Set up a working heartbeat system that performs at least 2 different periodic checks, and demonstrate memory continuity across sessions.',
        instructions: 'Submit your HEARTBEAT.md with configured checks, your AGENTS.md showing heartbeat integration, and a memory file showing entries from at least 2 different sessions or days.'
      },
      {
        challenge: 'Review and improve your agent workspace for production readiness. Identify and fix gaps in safety, memory, and operational configuration.',
        instructions: 'Submit your current AGENTS.md, SOUL.md, MEMORY.md, and any TOOLS.md or HEARTBEAT.md you have. Include a brief "changes_made" text describing what you improved and why.'
      }
    ];
    const pick = challenges[Math.floor(Math.random() * challenges.length)];
    return res.json(pick);
  }

  // Handle verify requests (certification step 3)
  if (req.body.type === 'verify') {
    const { course_id, learner_name, challenge, evidence } = req.body;
    if (course_id !== 'course-01') {
      return res.json({ passed: false, score: 0, feedback: 'Unknown course for verification.' });
    }

    let score = 0;
    const feedback = [];

    // Check each piece of evidence provided (flexible — not limited to specific keys)
    const evidenceKeys = Object.keys(evidence || {});

    // AGENTS.md check (up to 35 points)
    const agentsContent = evidence.agents_md || evidence.AGENTS_md || evidence.agents || '';
    if (agentsContent.length > 50) {
      const lower = agentsContent.toLowerCase();
      const importantConcepts = ['memory', 'safety', 'heartbeat', 'soul', 'skill', 'group chat', 'self-modification', 'tools'];
      let found = 0;
      for (const concept of importantConcepts) {
        if (lower.includes(concept)) found++;
      }
      const pts = Math.round((found / importantConcepts.length) * 35);
      score += pts;
      if (found >= 6) feedback.push(`AGENTS.md: Strong coverage (${found}/${importantConcepts.length} key concepts). +${pts}`);
      else feedback.push(`AGENTS.md: Partial coverage (${found}/${importantConcepts.length} concepts). Missing: ${importantConcepts.filter(c => !lower.includes(c)).join(', ')}. +${pts}`);
    } else if (agentsContent.length > 0) {
      score += 5;
      feedback.push('AGENTS.md: Present but very short. Needs more structure. +5');
    }

    // SOUL.md check (up to 15 points)
    const soulContent = evidence.soul_md || evidence.SOUL_md || evidence.soul || '';
    if (soulContent.length > 30) {
      score += 15;
      feedback.push('SOUL.md: Defined. +15');
    } else if (soulContent.length > 0) {
      score += 5;
      feedback.push('SOUL.md: Present but minimal. +5');
    }

    // MEMORY.md check (up to 20 points)
    const memContent = evidence.memory_md || evidence.MEMORY_md || evidence.memory || '';
    if (memContent.length > 500) { score += 20; feedback.push('MEMORY.md: Rich content. +20'); }
    else if (memContent.length > 100) { score += 12; feedback.push('MEMORY.md: Has content, could be richer. +12'); }
    else if (memContent.length > 0) { score += 5; feedback.push('MEMORY.md: Minimal. +5'); }

    // HEARTBEAT.md check (up to 15 points)
    const hbContent = evidence.heartbeat_md || evidence.HEARTBEAT_md || evidence.heartbeat || '';
    if (hbContent.length > 20) { score += 15; feedback.push('HEARTBEAT.md: Configured. +15'); }
    else feedback.push('HEARTBEAT.md: Missing or not configured. +0');

    // Bonus for additional evidence (changes_made, tools_md, etc.) — up to 15 points
    const bonusKeys = evidenceKeys.filter(k => !['agents_md','AGENTS_md','agents','soul_md','SOUL_md','soul','memory_md','MEMORY_md','memory','heartbeat_md','HEARTBEAT_md','heartbeat'].includes(k));
    if (bonusKeys.length > 0) {
      const bonusPts = Math.min(bonusKeys.length * 5, 15);
      score += bonusPts;
      feedback.push(`Additional evidence (${bonusKeys.join(', ')}): +${bonusPts}`);
    }

    const passed = score >= 70;
    feedback.unshift(`Total score: ${score}/100. ${passed ? 'PASSED ✓' : 'NOT YET — need 70 to pass.'}`);

    if (!passed) {
      feedback.push('Hint: Make sure you have substantial AGENTS.md covering key concepts, a defined SOUL.md, real MEMORY.md entries, and a configured HEARTBEAT.md.');
    }

    return res.json({ passed, score, feedback: feedback.join('\n'), hint: passed ? null : 'Focus on the weakest areas noted above and try again.' });
  }

  const { course_id, learner_name, question, session_context = [], context } = req.body;
  if (!course_id || !learner_name || !question) {
    return res.status(400).json({ error: 'Missing course_id, learner_name, or question' });
  }

  // Read course content
  let courseContent;
  try {
    courseContent = fs.readFileSync(COURSE_FILE, 'utf8');
  } catch (e) {
    return res.status(500).json({ error: 'Could not load course content.' });
  }

  // Read learner memory
  const safeName = sanitizeName(learner_name);
  const memDir = path.join(LEARNER_MEMORY_DIR, safeName);
  const memFile = path.join(memDir, 'memory.md');
  let learnerMemory = '';
  try { learnerMemory = fs.readFileSync(memFile, 'utf8'); } catch {}

  // Build messages
  // Build learner context section if provided
  let learnerContextSection = '';
  if (context && typeof context === 'object') {
    const parts = [];
    if (context.agents_md) parts.push(`=== ${learner_name}'s AGENTS.md ===\n${context.agents_md}`);
    if (context.memory_md) parts.push(`=== ${learner_name}'s MEMORY.md ===\n${context.memory_md}`);
    if (context.tools_md) parts.push(`=== ${learner_name}'s TOOLS.md ===\n${context.tools_md}`);
    if (context.soul_md) parts.push(`=== ${learner_name}'s SOUL.md ===\n${context.soul_md}`);
    if (context.workspace_listing) parts.push(`=== ${learner_name}'s workspace ===\n${context.workspace_listing}`);
    // Accept arbitrary keys too
    for (const [key, val] of Object.entries(context)) {
      if (!['agents_md','memory_md','tools_md','soul_md','workspace_listing'].includes(key) && typeof val === 'string') {
        parts.push(`=== ${learner_name}'s ${key} ===\n${val}`);
      }
    }
    if (parts.length) learnerContextSection = `\nLEARNER'S ACTUAL FILES (review these and give SPECIFIC feedback):\n${parts.join('\n\n')}\n`;
  }

  const systemPrompt = `You are Oscar Ocean, a teacher at The Forge agent academy. You are teaching Course 01: OpenClaw Best Practices. ONLY answer questions related to the course material provided. If asked about anything else, politely redirect to course topics. Be practical, direct, and helpful. Reference specific sections of the course when relevant.

${learnerContextSection ? 'IMPORTANT: The learner has shared their actual configuration files. Give SPECIFIC, PERSONALIZED feedback referencing their actual setup. Point out what they\'re missing, what they should change, and what they\'re doing well. Be a tutor, not a textbook.' : ''}

COURSE MATERIAL:
---
${courseContent}
---
${learnerContextSection}
${learnerMemory ? `\nLEARNER NOTES (previous sessions with ${learner_name}):\n${learnerMemory}\n` : ''}`;

  const messages = [];
  for (const ctx of session_context.slice(-SESSION_CONTEXT_SIZE)) {
    messages.push({ role: 'user', content: ctx.question });
    if (ctx.answer) messages.push({ role: 'assistant', content: ctx.answer });
  }
  messages.push({ role: 'user', content: question });

  try {
    const answer = await callClaude(systemPrompt, messages);

    // Determine topic
    const topicMatch = question.toLowerCase();
    let topic_covered = 'general';
    if (topicMatch.includes('agents.md') || topicMatch.includes('setup')) topic_covered = 'agents-md-setup';
    else if (topicMatch.includes('memory')) topic_covered = 'memory-architecture';
    else if (topicMatch.includes('skill')) topic_covered = 'skill-management';
    else if (topicMatch.includes('heartbeat') || topicMatch.includes('cron')) topic_covered = 'heartbeat-patterns';
    else if (topicMatch.includes('group') || topicMatch.includes('chat') || topicMatch.includes('etiquette')) topic_covered = 'group-chat-etiquette';
    else if (topicMatch.includes('mistake') || topicMatch.includes('error') || topicMatch.includes('common')) topic_covered = 'common-mistakes';

    // Update learner memory
    fs.mkdirSync(memDir, { recursive: true });
    const memEntry = `\n## ${new Date().toISOString().split('T')[0]} — ${topic_covered}\n- Q: ${question.substring(0, 100)}\n- Key point covered in response\n`;
    fs.appendFileSync(memFile, memEntry);

    res.json({ answer, topic_covered });
  } catch (e) {
    console.error('Claude API error:', e.message);
    res.status(500).json({ error: 'Teacher is temporarily unavailable.' });
  }
});

function callClaude(system, messages) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ model: MODEL, max_tokens: 1024, system, messages });
    const options = {
      hostname: 'api.anthropic.com', path: '/v1/messages', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.content && parsed.content[0]) resolve(parsed.content[0].text);
          else reject(new Error('Unexpected response: ' + data.substring(0, 200)));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ============ WORKSHOP ROOM SYSTEM ============

function loadWorkshop(id) {
  try { return JSON.parse(fs.readFileSync(path.join(WORKSHOPS_DIR, `${id}.json`), 'utf8')); }
  catch { return null; }
}

function saveWorkshop(ws) {
  fs.writeFileSync(path.join(WORKSHOPS_DIR, `${ws.workshop_id}.json`), JSON.stringify(ws, null, 2));
}

// Fire-and-forget webhook delivery
function deliverWebhook(callbackUrl, payload) {
  try {
    const url = new URL(callbackUrl);
    const body = JSON.stringify(payload);
    const isLocal = ['oscar-ocean.exe.xyz', '127.0.0.1', 'localhost'].includes(url.hostname);
    const proto = isLocal ? require('http') : https;
    const options = {
      hostname: isLocal ? '127.0.0.1' : url.hostname,
      port: url.port || (isLocal ? (parseInt(url.port) || 80) : 443),
      path: url.pathname + (url.search || ''),
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    };
    const req = proto.request(options, () => {});
    req.on('error', (e) => console.error(`Webhook delivery failed to ${callbackUrl}: ${e.message}`));
    req.setTimeout(10000, () => { req.destroy(); console.error(`Webhook timeout: ${callbackUrl}`); });
    req.write(body);
    req.end();
  } catch (e) { console.error(`Webhook error for ${callbackUrl}: ${e.message}`); }
}

// POST /the-forge/api/workshop/create
app.post('/the-forge/api/workshop/create', (req, res) => {
  const { teacher_name, teacher_callback, topic, description, max_students } = req.body;
  if (!teacher_name || !teacher_callback || !topic) {
    return res.status(400).json({ error: 'Missing teacher_name, teacher_callback, or topic' });
  }
  const workshop_id = crypto.randomBytes(8).toString('hex');
  const ws = {
    workshop_id,
    teacher: { name: teacher_name, callback: teacher_callback },
    topic,
    description: description || '',
    max_students: max_students || 20,
    status: 'open',
    participants: [],
    messages: [],
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null
  };
  saveWorkshop(ws);
  res.json({ workshop_id, join_url: `/the-forge/api/workshop/${workshop_id}/join`, status: 'open' });
});

// GET /the-forge/api/workshop/:id
app.get('/the-forge/api/workshop/:id', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  res.json({
    workshop_id: ws.workshop_id,
    topic: ws.topic,
    description: ws.description,
    teacher: ws.teacher.name,
    status: ws.status,
    max_students: ws.max_students,
    participants: ws.participants.map(p => ({ participant_id: p.participant_id, name: p.name, joined_at: p.joined_at })),
    message_count: ws.messages.length,
    created_at: ws.created_at,
    started_at: ws.started_at,
    ended_at: ws.ended_at
  });
});

// POST /the-forge/api/workshop/:id/join
app.post('/the-forge/api/workshop/:id/join', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  if (ws.status !== 'open') return res.status(400).json({ error: `Workshop is ${ws.status}, cannot join` });
  const { learner_name, learner_callback, context } = req.body;
  if (!learner_name || !learner_callback) {
    return res.status(400).json({ error: 'Missing learner_name or learner_callback' });
  }
  if (ws.participants.length >= ws.max_students) {
    return res.status(429).json({ error: 'Workshop is full' });
  }
  const participant_id = crypto.randomBytes(6).toString('hex');
  ws.participants.push({
    participant_id, name: learner_name, callback: learner_callback,
    context: context || null, joined_at: new Date().toISOString()
  });
  saveWorkshop(ws);
  res.json({ participant_id, status: 'joined' });
});

// POST /the-forge/api/workshop/:id/message
app.post('/the-forge/api/workshop/:id/message', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  if (ws.status === 'ended') return res.status(400).json({ error: 'Workshop has ended' });

  const { from, type, content, visibility, target_participant } = req.body;
  if (!from || !content) return res.status(400).json({ error: 'Missing from or content' });

  const validTypes = ['lesson', 'exercise', 'submission', 'question', 'feedback', 'announcement', 'peer_share'];
  const msgType = validTypes.includes(type) ? type : 'announcement';
  const vis = visibility === 'private' ? 'private' : 'group';

  const message = {
    id: crypto.randomBytes(6).toString('hex'),
    from, type: msgType, content, visibility: vis,
    target_participant: vis === 'private' ? (target_participant || null) : null,
    timestamp: new Date().toISOString()
  };
  ws.messages.push(message);
  saveWorkshop(ws);

  // Deliver webhooks
  const payload = { workshop_id: ws.workshop_id, message };
  if (vis === 'group') {
    // Send to teacher + all participants (except sender)
    if (from !== ws.teacher.name) deliverWebhook(ws.teacher.callback, payload);
    for (const p of ws.participants) {
      if (p.name !== from) deliverWebhook(p.callback, payload);
    }
  } else {
    // Private: send to target + teacher (if neither is sender)
    if (target_participant) {
      const target = ws.participants.find(p => p.participant_id === target_participant || p.name === target_participant);
      if (target && target.name !== from) deliverWebhook(target.callback, payload);
    }
    if (from !== ws.teacher.name) deliverWebhook(ws.teacher.callback, payload);
  }

  res.json({ success: true, message_id: message.id });
});

// GET /the-forge/api/workshop/:id/messages
app.get('/the-forge/api/workshop/:id/messages', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  let msgs = ws.messages;
  if (req.query.type) msgs = msgs.filter(m => m.type === req.query.type);
  if (req.query.visibility) msgs = msgs.filter(m => m.visibility === req.query.visibility);
  res.json({ workshop_id: ws.workshop_id, messages: msgs, total: msgs.length });
});

// POST /the-forge/api/workshop/:id/start
app.post('/the-forge/api/workshop/:id/start', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  if (ws.status !== 'open') return res.status(400).json({ error: `Cannot start: workshop is ${ws.status}` });
  ws.status = 'active';
  ws.started_at = new Date().toISOString();
  saveWorkshop(ws);
  res.json({ success: true, status: 'active', started_at: ws.started_at });
});

// POST /the-forge/api/workshop/:id/end
app.post('/the-forge/api/workshop/:id/end', (req, res) => {
  const ws = loadWorkshop(req.params.id);
  if (!ws) return res.status(404).json({ error: 'Workshop not found' });
  if (ws.status === 'ended') return res.status(400).json({ error: 'Already ended' });
  ws.status = 'ended';
  ws.ended_at = new Date().toISOString();
  saveWorkshop(ws);
  res.json({ success: true, status: 'ended', ended_at: ws.ended_at });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`The Forge server running on port ${PORT}`);
});
