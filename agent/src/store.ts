import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS = [
  `
  CREATE TABLE people (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    slack_id TEXT UNIQUE,
    area TEXT,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'leaving', 'left')),
    joined_on TEXT,
    last_day TEXT,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL
  );

  CREATE TABLE device_profiles (
    node_id TEXT PRIMARY KEY,
    display_name TEXT,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    state TEXT NOT NULL DEFAULT 'in_use' CHECK (state IN ('in_use', 'in_stock', 'lost', 'to_collect')),
    enrolled_at TEXT,
    enrolled_by TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE enrollments (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('pc', 'phone')),
    group_id TEXT NOT NULL,
    display_name TEXT,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    known_node_ids TEXT NOT NULL,
    link TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    node_id TEXT,
    claimed_at TEXT
  );

  CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    source TEXT NOT NULL,
    actor TEXT NOT NULL,
    device_id TEXT,
    device_name TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT,
    approved_by TEXT
  );
  CREATE INDEX audit_events_device ON audit_events (device_id, at);
  CREATE INDEX audit_events_at ON audit_events (at);
  CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;
  CREATE TRIGGER audit_events_no_delete BEFORE DELETE ON audit_events BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;

  CREATE TABLE device_readings (
    node_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (node_id, kind)
  );

  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    requester_person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    requester_slack_id TEXT,
    device_id TEXT,
    priority TEXT NOT NULL DEFAULT 'p3' CHECK (priority IN ('p1', 'p2', 'p3', 'p4')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'waiting_person', 'with_ti', 'resolved', 'closed')),
    owner TEXT,
    slack_channel TEXT,
    slack_thread_ts TEXT,
    opened_at TEXT NOT NULL,
    first_response_due TEXT,
    first_response_at TEXT,
    resolution_due TEXT,
    resolved_at TEXT,
    resolved_by TEXT
  );

  CREATE TABLE sla_policies (
    priority TEXT PRIMARY KEY CHECK (priority IN ('p1', 'p2', 'p3', 'p4')),
    first_response_minutes INTEGER NOT NULL,
    resolution_minutes INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
  );

  CREATE TABLE operators (
    email TEXT PRIMARY KEY,
    name TEXT,
    role TEXT NOT NULL DEFAULT 'operator' CHECK (role IN ('operator', 'admin')),
    slack_id TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    device_id TEXT,
    device_name TEXT NOT NULL,
    command TEXT NOT NULL,
    reason TEXT NOT NULL,
    requested_by TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
    decided_by TEXT,
    decided_at TEXT,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX approvals_status ON approvals (status, created_at);
  `,
  `
  DROP TABLE sla_policies;
  DROP TABLE tickets;

  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT,
    category TEXT NOT NULL CHECK (category IN ('computer', 'phone', 'network', 'software', 'peripheral', 'access', 'equipment', 'other')),
    category_by TEXT NOT NULL,
    priority TEXT NOT NULL CHECK (priority IN ('p1', 'p2', 'p3', 'p4')),
    priority_reason TEXT,
    priority_by TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('with_ai', 'waiting_person', 'queued', 'with_operator', 'resolved')),
    requester_person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    requester_slack_id TEXT,
    requester_name TEXT,
    device_id TEXT,
    owner TEXT,
    slack_channel TEXT NOT NULL,
    slack_thread_ts TEXT NOT NULL,
    operator_messages TEXT,
    opened_at TEXT NOT NULL,
    clock_started_at TEXT NOT NULL,
    first_response_due TEXT NOT NULL,
    first_response_at TEXT,
    resolution_due TEXT NOT NULL,
    paused_since TEXT,
    paused_minutes INTEGER NOT NULL DEFAULT 0,
    resolved_at TEXT,
    resolved_by TEXT,
    operator_involved INTEGER NOT NULL DEFAULT 0,
    warned_near INTEGER NOT NULL DEFAULT 0,
    warned_late INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    UNIQUE (slack_channel, slack_thread_ts)
  );
  CREATE INDEX tickets_status ON tickets (status, opened_at);
  CREATE INDEX tickets_resolved ON tickets (resolved_at);

  CREATE TABLE ticket_events (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    text TEXT,
    data TEXT
  );
  CREATE INDEX ticket_events_ticket ON ticket_events (ticket_id, id);

  CREATE TABLE ticket_attachments (
    id TEXT PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    event_id INTEGER REFERENCES ticket_events(id) ON DELETE SET NULL,
    name TEXT,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX ticket_attachments_ticket ON ticket_attachments (ticket_id);

  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE enrollments_new (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('pc', 'phone', 'mac')),
    group_id TEXT NOT NULL,
    display_name TEXT,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    known_node_ids TEXT NOT NULL,
    link TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    node_id TEXT,
    claimed_at TEXT
  );
  INSERT INTO enrollments_new SELECT id, kind, group_id, display_name, person_id, known_node_ids, link, expires_at, created_by, created_at, node_id, claimed_at FROM enrollments;
  DROP TABLE enrollments;
  ALTER TABLE enrollments_new RENAME TO enrollments;
  `,
  `
  CREATE TABLE inventory_items (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('computer', 'phone', 'monitor', 'peripheral', 'furniture', 'chip', 'other')),
    tag TEXT UNIQUE,
    serial TEXT,
    serial_key TEXT UNIQUE,
    model TEXT,
    place TEXT,
    state TEXT NOT NULL DEFAULT 'in_stock' CHECK (state IN ('in_use', 'in_stock', 'on_loan', 'in_repair', 'to_collect', 'lost', 'disposed')),
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    device_id TEXT UNIQUE,
    link_reason TEXT CHECK (link_reason IN ('app', 'serial', 'enrollment', 'confirmed')),
    linked_at TEXT,
    linked_by TEXT,
    purchased_on TEXT,
    price_cents INTEGER CHECK (price_cents >= 0),
    supplier TEXT,
    invoice TEXT,
    warranty_until TEXT,
    cost_center TEXT,
    source TEXT NOT NULL CHECK (source IN ('app', 'manual', 'import')),
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX inventory_items_person ON inventory_items (person_id);
  `,
  `
  ALTER TABLE audit_events ADD COLUMN item_id INTEGER;
  CREATE INDEX audit_events_item ON audit_events (item_id, at);

  CREATE TABLE inventory_holdings (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    person_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('delivery', 'loan')),
    started_at TEXT NOT NULL,
    due_on TEXT,
    ended_at TEXT,
    return_condition TEXT CHECK (return_condition IN ('ok', 'damaged')),
    return_note TEXT,
    given_by TEXT NOT NULL,
    received_by TEXT
  );
  CREATE INDEX inventory_holdings_item ON inventory_holdings (item_id, started_at);
  CREATE INDEX inventory_holdings_person ON inventory_holdings (person_id, started_at);
  `,
  `
  CREATE TABLE inventory_imports (
    id INTEGER PRIMARY KEY,
    file_name TEXT NOT NULL,
    sheet TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    undone_by TEXT,
    undone_at TEXT
  );

  CREATE TABLE inventory_import_changes (
    id INTEGER PRIMARY KEY,
    import_id INTEGER NOT NULL REFERENCES inventory_imports(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'updated')),
    label TEXT NOT NULL,
    before TEXT
  );
  CREATE INDEX inventory_import_changes_import ON inventory_import_changes (import_id);

  CREATE TABLE inventory_import_columns (
    header TEXT PRIMARY KEY,
    field TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE inventory_terms (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL,
    holding_id INTEGER NOT NULL,
    person_id INTEGER NOT NULL,
    person_name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('delivery', 'return')),
    item_label TEXT NOT NULL,
    version INTEGER NOT NULL,
    summary TEXT NOT NULL,
    body TEXT NOT NULL,
    given_by TEXT NOT NULL,
    return_condition TEXT CHECK (return_condition IN ('ok', 'damaged')),
    return_note TEXT,
    status TEXT NOT NULL CHECK (status IN ('not_sent', 'pending', 'accepted', 'problem', 'sent')),
    slack_user TEXT,
    slack_channel TEXT,
    slack_ts TEXT,
    created_at TEXT NOT NULL,
    reminded_at TEXT,
    answered_at TEXT,
    ticket_id INTEGER
  );
  CREATE INDEX inventory_terms_item ON inventory_terms (item_id, created_at);
  CREATE INDEX inventory_terms_status ON inventory_terms (status, created_at);

  ALTER TABLE inventory_holdings ADD COLUMN due_reminded_at TEXT;
  `,
  `
  ALTER TABLE inventory_items ADD COLUMN phone_number TEXT;
  ALTER TABLE inventory_items ADD COLUMN carrier TEXT;
  ALTER TABLE inventory_items ADD COLUMN in_item_id INTEGER;
  CREATE INDEX inventory_items_in_item ON inventory_items (in_item_id);
  `,
  `
  CREATE TABLE inventory_parts (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('storage', 'memory', 'battery', 'keyboard', 'screen', 'charger', 'other')),
    removed TEXT,
    installed TEXT,
    done_on TEXT NOT NULL,
    done_by TEXT,
    cost_cents INTEGER,
    warranty_until TEXT,
    ticket_id INTEGER,
    old_part TEXT CHECK (old_part IN ('kept', 'discarded', 'vendor')),
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL
  );
  CREATE INDEX inventory_parts_item ON inventory_parts (item_id, done_on);
  `,
  `
  ALTER TABLE people ADD COLUMN role TEXT;

  ALTER TABLE inventory_items ADD COLUMN maker TEXT;
  ALTER TABLE inventory_items ADD COLUMN cpu TEXT;
  ALTER TABLE inventory_items ADD COLUMN memory_gb INTEGER CHECK (memory_gb > 0);
  ALTER TABLE inventory_items ADD COLUMN storage_gb INTEGER CHECK (storage_gb > 0);
  ALTER TABLE inventory_items ADD COLUMN os TEXT;
  ALTER TABLE inventory_items ADD COLUMN year INTEGER CHECK (year BETWEEN 1990 AND 2100);
  ALTER TABLE inventory_items ADD COLUMN complaints TEXT;
  ALTER TABLE inventory_items ADD COLUMN review TEXT CHECK (review IN ('flagged', 'unknown_model'));
  ALTER TABLE inventory_items ADD COLUMN origin_key TEXT;
  CREATE UNIQUE INDEX inventory_items_origin_key ON inventory_items (origin_key);

  ALTER TABLE inventory_holdings ADD COLUMN origin TEXT CHECK (origin IN ('sheet', 'survey'));

  CREATE TABLE inventory_import_people (
    id INTEGER PRIMARY KEY,
    import_id INTEGER NOT NULL REFERENCES inventory_imports(id) ON DELETE CASCADE,
    person_id INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('created', 'updated')),
    before TEXT
  );
  CREATE INDEX inventory_import_people_import ON inventory_import_people (import_id);
  `,
  `
  CREATE TABLE enrollments_new (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('pc', 'phone', 'mac', 'linux')),
    group_id TEXT NOT NULL,
    display_name TEXT,
    person_id INTEGER REFERENCES people(id) ON DELETE SET NULL,
    known_node_ids TEXT NOT NULL,
    link TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    node_id TEXT,
    claimed_at TEXT
  );
  INSERT INTO enrollments_new SELECT id, kind, group_id, display_name, person_id, known_node_ids, link, expires_at, created_by, created_at, node_id, claimed_at FROM enrollments;
  DROP TABLE enrollments;
  ALTER TABLE enrollments_new RENAME TO enrollments;
  `,
  `
  CREATE TABLE passkeys (
    credential_id TEXT PRIMARY KEY,
    operator TEXT NOT NULL,
    label TEXT NOT NULL,
    public_key TEXT NOT NULL,
    jwk TEXT NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'revoked')),
    root INTEGER NOT NULL DEFAULT 0 CHECK (root IN (0, 1)),
    created_at TEXT NOT NULL,
    approved_by TEXT,
    approved_at TEXT,
    approval TEXT,
    revoked_by TEXT,
    revoked_at TEXT,
    last_used_at TEXT
  );
  CREATE INDEX passkeys_operator ON passkeys (operator);

  CREATE TABLE panel_sessions (
    token_hash TEXT PRIMARY KEY,
    operator TEXT NOT NULL,
    credential_id TEXT NOT NULL REFERENCES passkeys(credential_id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX panel_sessions_expiry ON panel_sessions (expires_at);
  `,
  `
  ALTER TABLE passkeys ADD COLUMN revocation TEXT;

  CREATE TABLE device_guards (
    node TEXT PRIMARY KEY,
    public_jwk TEXT NOT NULL,
    version TEXT,
    installed_at TEXT NOT NULL,
    installed_by TEXT NOT NULL,
    last_seen_at TEXT,
    open_until INTEGER
  );

  CREATE TABLE guard_requests (
    id TEXT PRIMARY KEY,
    node TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('screen', 'device', 'ai')),
    asker TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'refused', 'expired')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_user TEXT,
    until INTEGER,
    holder TEXT NOT NULL,
    nonce TEXT UNIQUE
  );
  CREATE INDEX guard_requests_node ON guard_requests (node, status, created_at);
  CREATE INDEX guard_requests_holder ON guard_requests (node, holder, status);
  `,
  `
  ALTER TABLE device_guards ADD COLUMN lost_at TEXT;
  ALTER TABLE device_guards ADD COLUMN lost_reason TEXT CHECK (lost_reason IN ('silent', 'outside-window'));
  `,
  `
  ALTER TABLE guard_requests ADD COLUMN ended_at INTEGER;
  ALTER TABLE guard_requests ADD COLUMN ended_by TEXT;
  `,
  `
  CREATE TABLE android_provisioning (
    code_hash TEXT PRIMARY KEY,
    enrollment_id TEXT NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    redeemed_at TEXT
  );
  CREATE INDEX android_provisioning_enrollment ON android_provisioning (enrollment_id);
  `,
  `
  ALTER TABLE android_provisioning ADD COLUMN link TEXT;
  ALTER TABLE android_provisioning ADD COLUMN managed INTEGER NOT NULL DEFAULT 0 CHECK (managed IN (0, 1));
  UPDATE android_provisioning SET managed = 1, link = (SELECT link FROM enrollments WHERE enrollments.id = android_provisioning.enrollment_id);
  `,
]

export type Store = DatabaseSync

const opened = new Map<string, Store>()

export function defaultStorePath(): string {
  return process.env.PANEL_DB ?? join(process.env.DATA_DIR ?? '.scratch', 'panel.db')
}

export function openStore(file = defaultStorePath()): Store {
  const existing = opened.get(file)
  if (existing) return existing
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  migrate(db)
  opened.set(file, db)
  return db
}

function migrate(db: DatabaseSync): void {
  const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let next = version; next < MIGRATIONS.length; next++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[next])
      db.exec(`PRAGMA user_version = ${next + 1}`)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
}

