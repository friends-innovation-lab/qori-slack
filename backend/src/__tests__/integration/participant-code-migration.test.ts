// Runs the add-participant-code migration against populated tables (ADR 0020
// data-import path) inside a throwaway schema, via search_path, so the shared
// fully-migrated test database is never touched.

import { Sequelize, QueryTypes } from 'sequelize';

const migration = require('../../database/migrations/20260602000000-add-participant-code');

const SCHEMA = 'participant_code_migration_test';

function connect(options: Record<string, unknown> = {}): Sequelize {
  return new Sequelize({
    username: process.env.TEST_DB_USER ?? process.env.USER ?? 'qori_test',
    password: process.env.TEST_DB_PASSWORD ?? '',
    database: process.env.TEST_DB_NAME ?? 'qori_test',
    host: process.env.TEST_DB_HOST ?? 'localhost',
    port: parseInt(process.env.TEST_DB_PORT ?? '5432', 10),
    dialect: 'postgres',
    logging: false,
    ...options,
  });
}

const admin = connect();
// addColumn/removeColumn schema-qualify their table (default "public"); the
// other statements are unqualified and resolve through search_path.
const scoped = connect({
  schema: SCHEMA,
  dialectOptions: { options: `-c search_path=${SCHEMA}` },
});

const up = () => migration.up(scoped.getQueryInterface(), Sequelize);
const down = () => migration.down(scoped.getQueryInterface(), Sequelize);

interface Row {
  study_id: number;
  participant_name: string;
  participant_code: string;
}

async function seed(rows: Array<[number, string, string]>): Promise<void> {
  for (const [studyId, name, createdAt] of rows) {
    await admin.query(
      `INSERT INTO ${SCHEMA}.study_participants (study_id, participant_name, created_at)
       VALUES (:studyId, :name, :createdAt)`,
      { replacements: { studyId, name, createdAt } },
    );
  }
}

async function codesByName(): Promise<Record<string, string>> {
  const rows = await admin.query<Row>(
    `SELECT study_id, participant_name, participant_code
     FROM ${SCHEMA}.study_participants ORDER BY id`,
    { type: QueryTypes.SELECT },
  );
  return Object.fromEntries(rows.map((r) => [r.participant_name, r.participant_code]));
}

async function hasParticipantCodeColumn(): Promise<boolean> {
  const rows = await admin.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = :schema AND table_name = 'study_participants'
       AND column_name = 'participant_code'`,
    { replacements: { schema: SCHEMA }, type: QueryTypes.SELECT },
  );
  return rows.length === 1;
}

beforeEach(async () => {
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  // Shape of study_participants just before this migration, minus unrelated columns
  await admin.query(`
    CREATE TABLE ${SCHEMA}.study_participants (
      id SERIAL PRIMARY KEY,
      study_id INTEGER NOT NULL,
      participant_name VARCHAR(255) NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
});

afterAll(async () => {
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await scoped.close();
  await admin.close();
});

describe('add-participant-code migration', () => {
  it('adds a NOT NULL participant_code with no default on an empty table', async () => {
    await up();

    const [column] = await admin.query<{ is_nullable: string; column_default: string | null }>(
      `SELECT is_nullable, column_default FROM information_schema.columns
       WHERE table_schema = :schema AND table_name = 'study_participants'
         AND column_name = 'participant_code'`,
      { replacements: { schema: SCHEMA }, type: QueryTypes.SELECT },
    );
    expect(column.is_nullable).toBe('NO');
    expect(column.column_default).toBeNull();
  });

  it('assigns existing participants sequential per-study codes in creation order', async () => {
    await seed([
      [1, 'study1-third', '2026-05-03T00:00:00Z'],
      [1, 'study1-first', '2026-05-01T00:00:00Z'],
      [2, 'study2-only', '2026-05-02T00:00:00Z'],
      [1, 'study1-second', '2026-05-02T00:00:00Z'],
    ]);

    await up();

    expect(await codesByName()).toEqual({
      'study1-first': 'PT-001',
      'study1-second': 'PT-002',
      'study1-third': 'PT-003',
      'study2-only': 'PT-001',
    });
  });

  it('breaks created_at ties by id so the numbering is deterministic', async () => {
    await seed([
      [1, 'inserted-first', '2026-05-01T00:00:00Z'],
      [1, 'inserted-second', '2026-05-01T00:00:00Z'],
    ]);

    await up();

    expect(await codesByName()).toEqual({
      'inserted-first': 'PT-001',
      'inserted-second': 'PT-002',
    });
  });

  it('keeps codes past PT-999 whole, so MAX+1 continues from the row count', async () => {
    await admin.query(`
      INSERT INTO ${SCHEMA}.study_participants (study_id, participant_name, created_at)
      SELECT 1, 'p' || n, TIMESTAMPTZ '2026-01-01' + n * INTERVAL '1 minute'
      FROM generate_series(1, 1000) AS n
    `);

    await up();

    const codes = await codesByName();
    expect(codes.p9).toBe('PT-009');
    expect(codes.p10).toBe('PT-010');
    expect(codes.p999).toBe('PT-999');
    expect(codes.p1000).toBe('PT-1000');

    // Same expression getNextParticipantCode() uses to pick the next code
    const [next] = await admin.query<{ next_code: number }>(
      `SELECT MAX(CAST(SUBSTRING(participant_code FROM 4) AS INTEGER)) + 1 AS next_code
       FROM ${SCHEMA}.study_participants WHERE study_id = 1`,
      { type: QueryTypes.SELECT },
    );
    expect(Number(next.next_code)).toBe(1001);
  });

  it('still enforces per-study uniqueness after the backfill', async () => {
    await seed([[1, 'existing', '2026-05-01T00:00:00Z']]);
    await up();

    await expect(
      admin.query(
        `INSERT INTO ${SCHEMA}.study_participants (study_id, participant_name, participant_code)
         VALUES (1, 'duplicate', 'PT-001')`,
      ),
    ).rejects.toThrow();
    await expect(
      admin.query(
        `INSERT INTO ${SCHEMA}.study_participants (study_id, participant_name, participant_code)
         VALUES (2, 'other-study', 'PT-001')`,
      ),
    ).resolves.toBeDefined();
  });

  it('rolls back completely on failure so a re-run is not blocked', async () => {
    await seed([[1, 'existing', '2026-05-01T00:00:00Z']]);
    // A relation already holding the constraint's name makes the final step fail
    await admin.query(
      `CREATE INDEX study_participants_study_id_participant_code_key
       ON ${SCHEMA}.study_participants (study_id)`,
    );

    await expect(up()).rejects.toThrow();
    expect(await hasParticipantCodeColumn()).toBe(false);

    await admin.query(`DROP INDEX ${SCHEMA}.study_participants_study_id_participant_code_key`);
    await up();
    expect(await codesByName()).toEqual({ existing: 'PT-001' });
  });

  it('down removes the column and constraint', async () => {
    await seed([[1, 'existing', '2026-05-01T00:00:00Z']]);
    await up();

    await down();

    expect(await hasParticipantCodeColumn()).toBe(false);
  });
});
