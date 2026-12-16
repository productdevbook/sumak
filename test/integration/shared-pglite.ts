import { PGlite } from "@electric-sql/pglite"

const RESET_SQL = `
DO $reset$
DECLARE r record;
BEGIN
  FOR r IN SELECT evtname FROM pg_event_trigger LOOP
    EXECUTE format('DROP EVENT TRIGGER %I CASCADE', r.evtname);
  END LOOP;
  FOR r IN SELECT pubname FROM pg_publication LOOP
    EXECUTE format('DROP PUBLICATION %I', r.pubname);
  END LOOP;
  FOR r IN SELECT extname FROM pg_extension WHERE extname <> 'plpgsql' LOOP
    EXECUTE format('DROP EXTENSION %I CASCADE', r.extname);
  END LOOP;
  FOR r IN
    SELECT nspname FROM pg_namespace
    WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public')
  LOOP
    EXECUTE format('DROP SCHEMA %I CASCADE', r.nspname);
  END LOOP;
  DROP SCHEMA public CASCADE;
  CREATE SCHEMA public AUTHORIZATION pg_database_owner;
  GRANT USAGE ON SCHEMA public TO PUBLIC;
  FOR r IN SELECT rolname FROM pg_roles WHERE rolname !~ '^pg_' AND rolname <> current_user LOOP
    EXECUTE format('DROP OWNED BY %I', r.rolname);
    EXECUTE format('DROP ROLE %I', r.rolname);
  END LOOP;
END
$reset$
`

let booted: Promise<PGlite> | undefined

/**
 * One PGlite per vitest worker. Booting the WASM engine costs seconds, so files share it and each
 * call hands back a database wiped to its initial state (schemas, extensions, roles, publications,
 * session settings). `close()` on the returned handle is a no-op; the engine lives until the worker exits.
 */
export async function sharedPglite(): Promise<PGlite> {
  booted ??= (async () => {
    const pg = new PGlite()
    await pg.waitReady
    return pg
  })()
  const pg = await booted
  await pg.exec("DISCARD ALL")
  await pg.exec(RESET_SQL)
  return new Proxy(pg, {
    get(target, prop) {
      if (prop === "close") return async () => {}
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
}
