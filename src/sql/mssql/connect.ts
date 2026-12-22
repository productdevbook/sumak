import { EngineSetupError } from "../engine.ts"

interface ParsesConnectionStrings {
  readonly ConnectionPool: { parseConnectionString(text: string): object }
}

/**
 * The configuration of `mssql` for `mssql://user:password@host:1433?encrypt=false`, or for a
 * connection string as the package takes it.
 */
export function poolConfig(url: string, mssql: ParsesConnectionStrings): object {
  if (!/^(?:mssql|sqlserver):\/\//i.test(url))
    return mssql.ConnectionPool.parseConnectionString(url)
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // The text holds a password, so the message does not.
    throw new EngineSetupError("url", "the environment variable holds no URL")
  }
  const flag = (name: string): boolean | undefined => {
    const value = parsed.searchParams.get(name)
    return value === null ? undefined : value === "true"
  }
  return {
    server: parsed.hostname,
    port: parsed.port === "" ? 1433 : Number(parsed.port),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    options: {
      encrypt: flag("encrypt") ?? true,
      trustServerCertificate: flag("trustServerCertificate") ?? false,
    },
  }
}
