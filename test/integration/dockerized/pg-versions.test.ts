import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { FEATURES, supportsFeature } from "../../../src/dialect/features.ts"
import { pgDialect } from "../../../src/dialect/pg.ts"

const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
const enabled = env?.INTEGRATION_DB === "1"

type FeatureName = keyof typeof FEATURES

interface Probe {
  statements: string[]
  /** The statements manage their own transaction, or cannot run inside one. */
  bare?: true
}

const one = (statement: string): Probe => ({ statements: [statement] })
const items = "pgv_items"
const frame = (spec: string) => one(`SELECT sum(n) OVER (ORDER BY id ${spec}) FROM ${items}`)
const index = (spec: string) => one(`CREATE INDEX ON ${items} ${spec}`)
const explain = (options: string) => one(`EXPLAIN ${options} SELECT 1`)
const select = (expression: string) => one(`SELECT ${expression}`)
const transaction = (...statements: string[]): Probe => ({ statements, bare: true })

const PROBES: Record<string, Probe> = {
  RETURNING: one(`INSERT INTO ${items} (id) VALUES (100) RETURNING id`),
  RETURNING_UPDATE: one(`UPDATE ${items} SET n = 1 WHERE id = 1 RETURNING id`),
  RETURNING_DELETE: one(`DELETE FROM ${items} WHERE id = 1 RETURNING id`),
  DISTINCT_ON: one(`SELECT DISTINCT ON (name) id FROM ${items}`),
  INTERSECT_ALL: one(`SELECT id FROM ${items} INTERSECT ALL SELECT id FROM ${items}`),
  EXCEPT_ALL: one(`SELECT id FROM ${items} EXCEPT ALL SELECT id FROM ${items}`),
  BETWEEN_SYMMETRIC: select("1 WHERE 5 BETWEEN SYMMETRIC 10 AND 1"),
  IS_DISTINCT_FROM: select("1 IS DISTINCT FROM 2"),
  ILIKE: select("'a' ILIKE 'A'"),
  FETCH_WITH_TIES: one(`SELECT id FROM ${items} ORDER BY n FETCH FIRST 1 ROWS WITH TIES`),
  LATERAL_JOIN: one(`SELECT * FROM ${items} i, LATERAL (SELECT 1 AS x WHERE i.id > 0) l`),
  FULL_OUTER_JOIN: one(`SELECT * FROM ${items} a FULL OUTER JOIN pgv_other b ON a.id = b.item_id`),
  ON_CONFLICT: one(`INSERT INTO ${items} (id) VALUES (1) ON CONFLICT (id) DO NOTHING`),
  ON_CONFLICT_CONSTRAINT: one(
    `INSERT INTO ${items} (id) VALUES (1) ON CONFLICT ON CONSTRAINT pgv_items_pkey DO NOTHING`,
  ),
  UPDATE_ORDER_LIMIT: one(
    `WITH r AS MATERIALIZED (SELECT id FROM ${items} ORDER BY id LIMIT 1 FOR UPDATE) UPDATE ${items} SET n = 1 WHERE (id) IN (SELECT id FROM r)`,
  ),
  INSERT_OVERRIDING: one("INSERT INTO pgv_ident (id, v) OVERRIDING SYSTEM VALUE VALUES (5, 1)"),
  MERGE_STATEMENT: one(
    `MERGE INTO ${items} t USING pgv_other s ON t.id = s.item_id WHEN MATCHED THEN DELETE`,
  ),
  MERGE_RETURNING: one(
    `MERGE INTO ${items} t USING pgv_other s ON t.id = s.item_id WHEN MATCHED THEN DELETE RETURNING t.id`,
  ),
  FOR_UPDATE: one(`SELECT id FROM ${items} FOR UPDATE`),
  FOR_NO_KEY_UPDATE: one(`SELECT id FROM ${items} FOR NO KEY UPDATE`),
  FOR_UPDATE_OF: one(`SELECT id FROM ${items} FOR UPDATE OF ${items}`),
  SKIP_LOCKED: one(`SELECT id FROM ${items} FOR UPDATE SKIP LOCKED`),
  NOWAIT: one(`SELECT id FROM ${items} FOR UPDATE NOWAIT`),
  WINDOW_FUNCTIONS: one(`SELECT row_number() OVER (ORDER BY id) FROM ${items}`),
  WINDOW_FRAME_ROWS: frame("ROWS BETWEEN 1 PRECEDING AND CURRENT ROW"),
  WINDOW_FRAME_RANGE: frame("RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW"),
  WINDOW_FRAME_GROUPS: frame("GROUPS BETWEEN 1 PRECEDING AND CURRENT ROW"),
  FRAME_EXCLUDE: frame("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW"),
  FILTER_WHERE: one(`SELECT count(*) FILTER (WHERE n > 1) FROM ${items}`),
  STRING_AGG: one(`SELECT string_agg(name, ',') FROM ${items}`),
  ARRAY_AGG: one(`SELECT array_agg(name) FROM ${items}`),
  JSON_AGG_FN: one(`SELECT json_agg(name) FROM ${items}`),
  ANY_VALUE_FN: one(`SELECT any_value(name) FROM ${items}`),
  ORDERED_SET_AGGREGATES: one(
    `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY n) FROM ${items}`,
  ),
  STDDEV_FN: one(`SELECT stddev(n), stddev_pop(n), stddev_samp(n) FROM ${items}`),
  VARIANCE_FN: one(`SELECT variance(n), var_pop(n), var_samp(n) FROM ${items}`),
  LINEAR_REGRESSION_AGG: one(
    `SELECT corr(n, id), covar_pop(n, id), regr_slope(n, id) FROM ${items}`,
  ),
  BIT_AGGREGATES: one(`SELECT bit_and(n), bit_or(n) FROM ${items}`),
  BIT_XOR_AGG: one(`SELECT bit_xor(n) FROM ${items}`),
  BOOL_AGGREGATES: one(`SELECT bool_and(ok), bool_or(ok) FROM ${items}`),
  NTH_VALUE_FN: one(`SELECT nth_value(n, 2) OVER (ORDER BY id) FROM ${items}`),
  ARRAY_LITERALS: select("ARRAY[1, 2]"),
  ARRAY_CONTAINS_OPS: select(
    "ARRAY[1, 2] @> ARRAY[1], ARRAY[1] <@ ARRAY[1, 2], ARRAY[1] && ARRAY[1]",
  ),
  PG_ARRAY_FNS: select(
    "array_append(ARRAY[1], 2), array_cat(ARRAY[1], ARRAY[2]), unnest(ARRAY[1, 2])",
  ),
  QUANTIFIED_SUBQUERY: one(`SELECT 1 = ANY (SELECT id FROM ${items})`),
  QUANTIFIED_ARRAY: select("1 = ANY (ARRAY[1, 2])"),
  GROUPING_SETS: one(`SELECT name, n FROM ${items} GROUP BY GROUPING SETS ((name), (n))`),
  GROUPING_CUBE: one(`SELECT name, n FROM ${items} GROUP BY CUBE (name, n)`),
  GROUPING_ROLLUP: one(`SELECT name, n FROM ${items} GROUP BY ROLLUP (name, n)`),
  GROUPING_FN: one(`SELECT name, GROUPING(name) FROM ${items} GROUP BY ROLLUP (name)`),
  JSON_ARROW: one(`SELECT doc -> 'a', doc ->> 'a' FROM ${items}`),
  JSON_PATH_ARROW: one(`SELECT doc #> '{a}', doc #>> '{a}' FROM ${items}`),
  JSONB: select("'{\"a\": 1}'::jsonb"),
  IS_JSON_PREDICATE: select("'1' IS JSON"),
  IS_JSON_KIND: select("'{}' IS JSON OBJECT"),
  JSON_VALUE_FN: select("JSON_VALUE('{\"a\": 1}'::jsonb, '$.a')"),
  JSON_QUERY_FN: select("JSON_QUERY('{\"a\": [1]}'::jsonb, '$.a')"),
  JSON_EXISTS_FN: select("JSON_EXISTS('{\"a\": 1}'::jsonb, '$.a')"),
  JSON_BUILD_OBJECT_FN: select("json_build_object('a', 1)"),
  TO_JSON_FN: select("to_json(1)"),
  FTS_TSVECTOR: select("to_tsvector('english', 'a b') @@ to_tsquery('a')"),
  REGEXP_REPLACE_FN: select("regexp_replace('abc', 'b', 'x')"),
  REGEXP_LIKE_FN: select("regexp_like('abc', 'b')"),
  REGEXP_MATCHES_FN: select("regexp_matches('abc', 'b')"),
  REGEXP_SUBSTR_FN: select("regexp_substr('abc', 'b')"),
  OVERLAY_FN: select("overlay('abc' placing 'x' from 2)"),
  REVERSE_FN: select("reverse('abc')"),
  TRIM_CHARS_ARG: select("ltrim('xxa', 'x'), rtrim('axx', 'x')"),
  USER_FNS: select("current_user, session_user"),
  SYSTEM_USER_FN: select("system_user"),
  LOCAL_TIME_FNS: select("localtime, localtimestamp"),
  EXTRACT_FN: select("extract(year FROM now())"),
  DATE_TRUNC_FN: select("date_trunc('day', now())"),
  AGE_FN: select("age(now(), now())"),
  GREATEST_LEAST_FNS: select("greatest(1, 2), least(1, 2)"),
  PI_FN: select("pi()"),
  TRIGONOMETRY_FNS: select("sin(1), cos(1), tan(1), degrees(1), radians(1)"),
  IF_NOT_EXISTS_TABLE: one("CREATE TABLE IF NOT EXISTS pgv_tmp (id int)"),
  IF_EXISTS_DROP: one("DROP TABLE IF EXISTS pgv_missing"),
  RENAME_COLUMN: one(`ALTER TABLE ${items} RENAME COLUMN n TO n2`),
  CREATE_VIEW: one("CREATE VIEW pgv_v AS SELECT 1 AS x"),
  OR_REPLACE_VIEW: one("CREATE OR REPLACE VIEW pgv_v AS SELECT 1 AS x"),
  MATERIALIZED_VIEW: one("CREATE MATERIALIZED VIEW pgv_mv AS SELECT 1 AS x"),
  MATERIALIZED_VIEW_CONCURRENT_REFRESH: {
    statements: [
      "CREATE MATERIALIZED VIEW pgv_mv AS SELECT 1 AS x",
      "CREATE UNIQUE INDEX ON pgv_mv (x)",
      "REFRESH MATERIALIZED VIEW CONCURRENTLY pgv_mv",
    ],
  },
  GIN_INDEX: index("USING gin (doc)"),
  GIST_INDEX: index("USING gist (body)"),
  PARTIAL_INDEX: index("(n) WHERE n > 1"),
  INDEX_INCLUDE: index("(n) INCLUDE (name)"),
  INDEX_OPCLASS: index("(name text_pattern_ops)"),
  INDEX_NULLS_ORDER: index("(n DESC NULLS LAST)"),
  INDEX_STORAGE_PARAMS: index("(n) WITH (fillfactor = 70)"),
  INDEX_EXPRESSIONS: index("(lower(name))"),
  INDEX_COLLATE: index('(name COLLATE "C")'),
  INDEX_METHOD: index("USING hash (n)"),
  EXCLUDE_CONSTRAINTS: one("CREATE TABLE pgv_ex (r int4range, EXCLUDE USING gist (r WITH &&))"),
  DEFERRABLE_FOREIGN_KEYS: one(
    `CREATE TABLE pgv_fk (id int REFERENCES ${items} (id) DEFERRABLE INITIALLY DEFERRED)`,
  ),
  DEFERRABLE_UNIQUE: one("CREATE TABLE pgv_uq (id int UNIQUE DEFERRABLE INITIALLY DEFERRED)"),
  PARTITIONED_TABLES: {
    statements: [
      "CREATE TABLE pgv_part (id int) PARTITION BY RANGE (id)",
      "CREATE TABLE pgv_part_a PARTITION OF pgv_part FOR VALUES FROM (1) TO (10)",
      "ALTER TABLE pgv_part DETACH PARTITION pgv_part_a",
      "ALTER TABLE pgv_part ATTACH PARTITION pgv_part_a FOR VALUES FROM (1) TO (20)",
    ],
  },
  CASCADE_DROP: one("DROP TABLE pgv_other CASCADE"),
  OBJECT_COMMENTS: one(`COMMENT ON TABLE ${items} IS 'x'`),
  SEQUENCES: one("CREATE SEQUENCE pgv_seq"),
  SEQUENCE_FNS: {
    statements: [
      "CREATE SEQUENCE pgv_seq",
      "SELECT nextval('pgv_seq')",
      "SELECT currval('pgv_seq')",
      "SELECT setval('pgv_seq', 5)",
    ],
  },
  TRUNCATE_TABLE: one("TRUNCATE TABLE pgv_other"),
  TRUNCATE_PG_OPTIONS: one("TRUNCATE ONLY pgv_other, pgv_ident RESTART IDENTITY CASCADE"),
  VACUUM_STMT: { statements: [`VACUUM ${items}`], bare: true },
  ANALYZE_STMT: one(`ANALYZE ${items}`),
  REINDEX_STMT: one(`REINDEX TABLE ${items}`),
  ROW_LEVEL_SECURITY: {
    statements: [
      "ALTER TABLE pgv_other ENABLE ROW LEVEL SECURITY",
      "CREATE POLICY pgv_policy ON pgv_other USING (true)",
    ],
  },
  ROLES: { statements: ["CREATE ROLE pgv_role", `GRANT SELECT ON ${items} TO pgv_role`] },
  // Not citext: pg-types-roundtrip installs it in the same database at the same time.
  EXTENSIONS: one("CREATE EXTENSION IF NOT EXISTS fuzzystrmatch"),
  ALTER_COLUMN: one(`ALTER TABLE ${items} ALTER COLUMN name SET DEFAULT 'x'`),
  ALTER_TABLE_CONSTRAINTS: {
    statements: [
      `ALTER TABLE ${items} ADD CONSTRAINT pgv_chk CHECK (n > 0)`,
      `ALTER TABLE ${items} DROP CONSTRAINT pgv_chk`,
    ],
  },
  CUSTOM_TYPES: {
    statements: ["CREATE TYPE pgv_mood AS ENUM ('a', 'b')", "CREATE DOMAIN pgv_dom AS int"],
  },
  LOCK_TABLE_STMT: one(`LOCK TABLE ${items} IN ACCESS EXCLUSIVE MODE`),
  COPY_STMT: one(`COPY ${items} TO '/dev/null'`),
  CREATE_FUNCTION: one("CREATE FUNCTION pgv_f() RETURNS int LANGUAGE sql AS 'SELECT 1'"),
  CREATE_TRIGGER: {
    statements: [
      "CREATE FUNCTION pgv_trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
      `CREATE TRIGGER pgv_trigger BEFORE INSERT ON ${items} FOR EACH ROW EXECUTE FUNCTION pgv_trg()`,
    ],
  },
  PUBSUB: { statements: ["LISTEN pgv_channel", "NOTIFY pgv_channel", "UNLISTEN pgv_channel"] },
  TX_ISOLATION_INLINE: transaction("BEGIN ISOLATION LEVEL SERIALIZABLE", "ROLLBACK"),
  TX_READ_ONLY_INLINE: transaction("BEGIN READ ONLY", "ROLLBACK"),
  TX_COMMIT_CHAIN: transaction("BEGIN", "COMMIT AND CHAIN", "COMMIT"),
  TX_ROLLBACK_CHAIN: transaction("BEGIN", "ROLLBACK AND CHAIN", "ROLLBACK"),
  TX_DEFERRABLE: transaction("BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE", "ROLLBACK"),
  TX_RELEASE_SAVEPOINT: transaction(
    "BEGIN",
    "SAVEPOINT pgv_sp",
    "RELEASE SAVEPOINT pgv_sp",
    "ROLLBACK",
  ),
  EXPLAIN_ANALYZE: one("EXPLAIN ANALYZE SELECT 1"),
  EXPLAIN_JSON: explain("(FORMAT JSON)"),
  EXPLAIN_YAML: explain("(FORMAT YAML)"),
  EXPLAIN_XML: explain("(FORMAT XML)"),
  CAST_AS_JSON: select("CAST('{}' AS json)"),
  JSON_RETURNING_CLAUSE: select("JSON_VALUE('{\"a\": 1}'::jsonb, '$.a' RETURNING int)"),
  WINDOW_NULL_TREATMENT: one(`SELECT lag(n) IGNORE NULLS OVER (ORDER BY id) FROM ${items}`),
  FTS_WEB_QUERY: select("websearch_to_tsquery('english', 'a -b')"),
  FTS_RANK: select("ts_rank(to_tsvector('english', 'a b'), to_tsquery('a'))"),
  FTS_HIGHLIGHT: select("ts_headline('a b', to_tsquery('a'), 'StartSel=\"<\", StopSel=\">\"')"),
  JSON_CONTAINS_FN: one(`SELECT doc @> '{"a": 1}' FROM ${items}`),
  JSONB_OPERATORS: one(
    `SELECT doc <@ '{}', doc ? 'a', doc ?| '{a}', doc ?& '{a}', doc || '{}', doc #- '{a}', jsonb_set(doc, '{a}', '1') FROM ${items}`,
  ),
  VECTOR_DISTANCE: {
    statements: [
      "CREATE EXTENSION vector",
      "SELECT v <-> v, v <=> v, v <#> v, v <+> v FROM (SELECT '[1,2]'::vector AS v) t",
    ],
  },
  RANGE_OPERATORS: one(
    "SELECT r && m, r @> 1, r <@ m, r << m, r >> m, r &< m, r &> m, r -|- m, r + r, r * r, r - r, lower(m), upper(m), isempty(m) FROM (SELECT '[1,5)'::int4range AS r, '{[1,3)}'::int4multirange AS m) t",
  ),
  TRIGRAM_SEARCH: {
    statements: [
      "CREATE EXTENSION pg_trgm",
      "SELECT 'a' % 'a', 'a' %> 'a', 'a' %>> 'a', 'a' <-> 'a', 'a' <->> 'a', 'a' <->>> 'a', similarity('a', 'a'), word_similarity('a', 'a'), strict_word_similarity('a', 'a')",
    ],
  },
  PAD_FNS: select("lpad('a', 3, 'x'), rpad('a', 3, 'x')"),
  REPEAT_FN: select("repeat('a', 3)"),
  RANDOM_FN: select("random()"),
  TABLESAMPLE: one(`SELECT id FROM ${items} TABLESAMPLE BERNOULLI (50) REPEATABLE (42)`),
  CTE_MATERIALIZED: one("WITH x (id) AS MATERIALIZED (SELECT 1) SELECT id FROM x"),
  RECURSIVE_SEARCH_CYCLE: one(
    "WITH RECURSIVE t (n) AS (SELECT 1 UNION ALL SELECT n FROM t) SEARCH DEPTH FIRST BY n SET ord CYCLE n SET is_cycle USING path SELECT n FROM t ORDER BY ord",
  ),
  GENERATE_SERIES_FN: one("SELECT n FROM generate_series(1, 3) AS d (n)"),
  JSON_ELEMENTS_FN: one("SELECT v FROM jsonb_array_elements_text('[1]'::jsonb) AS e (v)"),
  JSON_ENTRIES_FN: one("SELECT k, v FROM jsonb_each('{\"a\": 1}'::jsonb) AS e (k, v)"),
  STRING_SPLIT_FN: one("SELECT v FROM string_to_table('a,b', ',') AS s (v)"),
  WITH_BEFORE_UPDATE_DELETE: one(
    `WITH x AS (SELECT 1 AS id) UPDATE ${items} SET n = 1 FROM x WHERE ${items}.id = x.id`,
  ),
}

/** The image of this suite has no PostGIS: the named file runs these on one that has it. */
const PROBED_ELSEWHERE: Partial<Record<FeatureName, string>> = {
  SPATIAL_FUNCTIONS: "test/integration/dockerized/postgis.test.ts",
}

const sinceOf = (name: FeatureName): string | undefined =>
  (FEATURES[name].since as Partial<Record<string, string>>).pg

const pgFeatures = (Object.keys(FEATURES) as FeatureName[]).filter(
  (name) => sinceOf(name) !== undefined,
)

let pool: any
let serverMajor = 0

beforeAll(async () => {
  if (!enabled) return
  const pg = (await import("pg" as string)) as { Pool: new (cfg: unknown) => any }
  const connect = (database: string) =>
    new pg.Pool({
      host: "127.0.0.1",
      port: Number(env?.LIVE_PG_PORT ?? 5433),
      user: "postgres",
      password: "sumak",
      database,
      max: 1,
    })
  // Two sessions that create the same extension in one database at the same time collide.
  const admin = connect("postgres")
  await admin.query("DROP DATABASE IF EXISTS sumak_versions WITH (FORCE)")
  await admin.query("CREATE DATABASE sumak_versions")
  await admin.end()
  pool = connect("sumak_versions")
  const version = await pool.query("SHOW server_version_num")
  serverMajor = Math.floor(Number(version.rows[0].server_version_num) / 10000)
  for (const statement of [
    "DROP TABLE IF EXISTS pgv_items, pgv_other, pgv_ident CASCADE",
    "CREATE TABLE pgv_items (id int PRIMARY KEY, name text, n int, ok boolean, doc jsonb, body tsvector)",
    "CREATE TABLE pgv_other (id int PRIMARY KEY, item_id int REFERENCES pgv_items (id))",
    "CREATE TABLE pgv_ident (id int GENERATED ALWAYS AS IDENTITY, v int)",
  ]) {
    await pool.query(statement)
  }
})

afterAll(async () => {
  if (!enabled) return
  await pool.query("DROP TABLE IF EXISTS pgv_items, pgv_other, pgv_ident CASCADE")
  await pool.end()
})

const attempt = async (probe: Probe): Promise<string | undefined> => {
  const client = await pool.connect()
  try {
    if (!probe.bare) await client.query("BEGIN")
    for (const statement of probe.statements) await client.query(statement)
    return undefined
  } catch (error) {
    return (error as Error).message
  } finally {
    await client.query("ROLLBACK").catch(() => {})
    client.release()
  }
}

describe("every PostgreSQL feature has a statement", () => {
  it("covers each entry that names pg, and no other", () => {
    const covered = [...Object.keys(PROBES), ...Object.keys(PROBED_ELSEWHERE)]
    expect(covered.toSorted()).toEqual([...pgFeatures].toSorted())
  })
})

describe.skipIf(!enabled)("the feature matrix against a live PostgreSQL", () => {
  it("runs on a supported server", () => {
    expect(serverMajor).toBeGreaterThanOrEqual(15)
  })

  it.each(pgFeatures.filter((name) => !(name in PROBED_ELSEWHERE)))(
    "%s runs exactly when the matrix says the server has it",
    async (name) => {
      const since = Number(sinceOf(name))
      const claimed = supportsFeature(pgDialect({ version: serverMajor }), name)
      expect(claimed, "the dialect reads the matrix").toBe(since <= serverMajor)
      const failure = await attempt(PROBES[name]!)
      if (claimed) expect(failure, `${name} on PostgreSQL ${serverMajor}`).toBeUndefined()
      else expect(failure, `${name} is newer than PostgreSQL ${serverMajor}`).toBeDefined()
    },
  )

  it("the oldest version the matrix names for pg is one the server can be", () => {
    const newest = Math.max(...pgFeatures.map((name) => Number(sinceOf(name))))
    expect(newest).toBeLessThanOrEqual(19)
  })
})
