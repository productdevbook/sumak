export interface SidebarItem {
  text: string
  link: string
}

export interface SidebarGroup {
  text: string
  items: SidebarItem[]
}

/** Every page of the site, in reading order. A page under docs/ that is not here fails a test. */
export const sidebar: SidebarGroup[] = [
  {
    text: "Start",
    items: [
      { text: "Introduction", link: "/" },
      { text: "Getting started", link: "/getting-started" },
      { text: "Schema", link: "/schema" },
      { text: "Dialects", link: "/dialects" },
      { text: "Playground", link: "/playground" },
      { text: "Coming from Drizzle", link: "/coming-from-drizzle" },
      { text: "Coming from Kysely", link: "/coming-from-kysely" },
      { text: "What sumak does not do", link: "/what-sumak-does-not-do" },
    ],
  },
  {
    text: "Recipes",
    items: [
      { text: "Data types per dialect", link: "/data-types" },
      { text: "Relations", link: "/relations" },
      { text: "Dynamic filters", link: "/dynamic-filters" },
      { text: "Build once, execute many times", link: "/compiled-queries" },
      { text: "Testing", link: "/testing" },
    ],
  },
  {
    text: "Queries",
    items: [
      { text: "SELECT", link: "/select" },
      { text: "WHERE", link: "/where" },
      { text: "Joins", link: "/joins" },
      { text: "Expressions", link: "/expressions" },
      { text: "Functions", link: "/functions" },
      { text: "Subqueries, set operations, CTEs", link: "/subqueries" },
      { text: "Writing data", link: "/writing" },
      { text: "Pagination", link: "/pagination" },
      { text: "Row locking and EXPLAIN", link: "/locking-and-explain" },
      { text: "Raw SQL", link: "/raw-sql" },
      { text: "SQL files", link: "/sql-files" },
      { text: "Full-text search", link: "/full-text-search" },
      { text: "Ranges", link: "/ranges" },
      { text: "PostGIS", link: "/postgis" },
      { text: "Temporal tables", link: "/temporal-tables" },
    ],
  },
  {
    text: "Running queries",
    items: [
      { text: "Drivers", link: "/drivers" },
      { text: "Running queries", link: "/running-queries" },
      { text: "Transactions", link: "/transactions" },
      { text: "Query events and logging", link: "/observability" },
      { text: "Errors", link: "/errors" },
      { text: "Runtime guarantees", link: "/runtime-guarantees" },
    ],
  },
  {
    text: "Plugins and hooks",
    items: [
      { text: "Plugins", link: "/plugins" },
      { text: "Row scoping by tenant", link: "/multi-tenant" },
      { text: "CASL", link: "/casl" },
      { text: "Hooks", link: "/hooks" },
      { text: "Query optimization", link: "/optimization" },
    ],
  },
  {
    text: "Schema and migrations",
    items: [
      { text: "Schema as code", link: "/schema-as-code" },
      { text: "Schema builder (DDL)", link: "/ddl" },
      { text: "Functions and triggers", link: "/database-functions" },
      { text: "Migrations", link: "/migrations" },
      { text: "Migration files", link: "/migration-files" },
      { text: "CLI", link: "/cli" },
      { text: "Introspection", link: "/introspection" },
    ],
  },
  {
    text: "Reference",
    items: [
      { text: "Dialect matrix", link: "/dialect-matrix" },
      { text: "Import map", link: "/import-map" },
      { text: "Architecture", link: "/architecture" },
      { text: "Rules for assistants", link: "/rules-for-assistants" },
    ],
  },
]
