const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const CACHE_TTL = 60 * 1000;
const listCache = new Map();

const TABLE_MAP = {
  projects: 'projects', nodes: 'nodes', issues: 'issues',
  users: 'users', groups: 'groups', weekly_config: 'weekly_config'
};

function dataFile(table) { return path.join(DATA_DIR, table + '.json'); }

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadTable(table) {
  ensureDir();
  const file = dataFile(table);
  if (!fs.existsSync(file)) {
    const empty = [];
    fs.writeFileSync(file, JSON.stringify(empty, null, 2), 'utf8');
    return empty;
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveTable(table, data) {
  ensureDir();
  fs.writeFileSync(dataFile(table), JSON.stringify(data, null, 2), 'utf8');
}

function nextId(rows) {
  if (rows.length === 0) return 1;
  return Math.max(...rows.map(r => r.id || 0)) + 1;
}

function getCached(key) {
  const entry = listCache.get(key);
  if (entry && Date.now() < entry.expireAt) return entry.data;
  listCache.delete(key);
  return null;
}

function setCache(key, data) {
  listCache.set(key, { data, expireAt: Date.now() + CACHE_TTL });
}

function invalidateCache(tableKey) {
  for (const k of listCache.keys()) {
    if (k.startsWith(tableKey + ':')) listCache.delete(k);
  }
}

// Row → Bitable format (same as original db.js)
function rowToRecord(row) {
  if (!row) return null;
  const { id, ...fields } = row;
  for (const key of ['plan_start','plan_end','actual_date','created_at','updated_at']) {
    if (fields[key] instanceof Date) fields[key] = fields[key].toISOString().split('T')[0];
    else if (fields[key] != null) fields[key] = String(fields[key]);
  }
  return { record_id: String(id), fields };
}
function rowsToRecords(rows) { return (rows || []).map(rowToRecord); }

// Simple filter matching
function matchFilter(row, filterStr) {
  if (!filterStr || !filterStr.trim()) return true;
  const andMatch = filterStr.match(/^AND\((.+)\)$/);
  if (andMatch) return splitTopLevel(andMatch[1]).every(p => matchFilter(row, p));
  const orMatch = filterStr.match(/^OR\((.+)\)$/);
  if (orMatch) return splitTopLevel(orMatch[1]).some(p => matchFilter(row, p));
  const fieldMatch = filterStr.match(/CurrentValue\.\[([^\]]+)\]\s*=\s*"([^"]*)"/);
  if (fieldMatch) {
    const val = String(row[fieldMatch[1]] || '');
    return val === fieldMatch[2];
  }
  return true;
}
function splitTopLevel(str) {
  const parts = []; let depth = 0; let cur = '';
  for (const ch of str) {
    if (ch === '(') { depth++; cur += ch; }
    else if (ch === ')') { depth--; cur += ch; }
    else if (ch === ',' && depth === 0) { parts.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ── CRUD ──────────────────────────────────────────────────────────────────

async function listRecords(tableKey, filter) {
  const table = TABLE_MAP[tableKey];
  if (!table) throw new Error('Unknown table: ' + tableKey);
  const filterStr = typeof filter === 'string' ? filter : (filter?.filter || '');
  const cacheKey = tableKey + ':' + filterStr;
  const cached = getCached(cacheKey);
  if (cached) return cached;
  let rows = loadTable(table);
  if (filterStr) rows = rows.filter(r => matchFilter(r, filterStr));
  rows.sort((a, b) => (a.id || 0) - (b.id || 0));
  const records = rowsToRecords(rows);
  setCache(cacheKey, records);
  return records;
}

async function getRecord(tableKey, recordId) {
  const table = TABLE_MAP[tableKey];
  if (!table) throw new Error('Unknown table: ' + tableKey);
  const rows = loadTable(table);
  const row = rows.find(r => String(r.id) === String(recordId));
  return rowToRecord(row || null);
}

async function createRecord(tableKey, fields) {
  const table = TABLE_MAP[tableKey];
  if (!table) throw new Error('Unknown table: ' + tableKey);
  const rows = loadTable(table);
  const data = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) data[k] = v === '' ? null : v;
  }
  data.id = nextId(rows);
  data.created_at = new Date().toISOString().split('T')[0];
  data.updated_at = data.created_at;
  rows.push(data);
  saveTable(table, rows);
  invalidateCache(tableKey);
  return rowToRecord(rows[rows.length - 1]);
}

async function updateRecord(tableKey, recordId, fields) {
  const table = TABLE_MAP[tableKey];
  if (!table) throw new Error('Unknown table: ' + tableKey);
  const rows = loadTable(table);
  const idx = rows.findIndex(r => String(r.id) === String(recordId));
  if (idx === -1) return null;
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) rows[idx][k] = v === '' ? null : v;
  }
  rows[idx].updated_at = new Date().toISOString().split('T')[0];
  saveTable(table, rows);
  invalidateCache(tableKey);
  return rowToRecord(rows[idx]);
}

async function deleteRecord(tableKey, recordId) {
  const table = TABLE_MAP[tableKey];
  if (!table) throw new Error('Unknown table: ' + tableKey);
  let rows = loadTable(table);
  rows = rows.filter(r => String(r.id) !== String(recordId));
  saveTable(table, rows);
  invalidateCache(tableKey);
}

async function batchCreateRecords(tableKey, records) {
  const created = [];
  for (const rec of records) {
    created.push(await createRecord(tableKey, rec.fields || rec));
  }
  return created;
}

// Simple SQL parser for COUNT queries used in projects.js
async function query(sql, params) {
  const countMatch = sql.match(/SELECT\s+COUNT\(\*\)\s+AS\s+(\w+)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+))?/i);
  if (countMatch) {
    const alias = countMatch[1];
    const table = countMatch[2];
    const where = countMatch[3];
    const rows = loadTable(table);
    let filtered = rows;
    if (where) {
      // Handle simple WHERE conditions
      // is_deleted != 1 OR is_deleted IS NULL
      const conditions = where.split(/ AND | OR /i).filter(Boolean);
      filtered = rows.filter(r => {
        for (const cond of conditions) {
          const trimmed = cond.trim().replace(/^\(|\)$/g, '').trim();
          // is_deleted != 1
          const neqMatch = trimmed.match(/(\w+)\s*!=\s*(\d+)/);
          if (neqMatch) {
            if (String(r[neqMatch[1]]) === neqMatch[2]) return false;
            continue;
          }
          // is_deleted IS NULL
          const isNullMatch = trimmed.match(/(\w+)\s+IS\s+NULL/i);
          if (isNullMatch) {
            if (r[isNullMatch[1]] != null) return false;
            continue;
          }
          // is_deleted IS NOT NULL
          const notNullMatch = trimmed.match(/(\w+)\s+IS\s+NOT\s+NULL/i);
          if (notNullMatch) {
            if (r[notNullMatch[1]] == null) return false;
            continue;
          }
          // field = value
          const eqMatch = trimmed.match(/(\w+)\s*=\s*(\?|\d+|'[^']*')/);
          if (eqMatch) {
            const val = eqMatch[2];
            if (val === '?') {
              const paramIdx = conditions.indexOf(cond);
              const pVal = params?.[paramIdx];
              if (String(r[eqMatch[1]]) !== String(pVal)) return false;
            } else {
              if (String(r[eqMatch[1]]) !== val.replace(/'/g, '')) return false;
            }
            continue;
          }
        }
        return true;
      });
    }
    const result = {};
    result[alias] = filtered.length;
    return [[result]];
  }
  return [[]];
}

const pool = null;

// Initialize with seed data
ensureDir();
['users','projects','nodes','issues','groups','weekly_config'].forEach(t => loadTable(t));

// Add default admin user if empty
const users = loadTable('users');
if (users.length === 0) {
  users.push({
    id: 1, feishu_open_id: 'admin_local', name: '本地管理员',
    avatar: '', role: 'admin',
    created_at: new Date().toISOString().split('T')[0],
    updated_at: new Date().toISOString().split('T')[0]
  });
  saveTable('users', users);
}

module.exports = {
  listRecords, getRecord, createRecord, updateRecord, deleteRecord,
  batchCreateRecords, query, invalidateCache, pool
};
