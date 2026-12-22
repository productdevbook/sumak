# Playground

Write a schema and a query, pick a database and press Run to see the SQL and its parameters. The editors know the types of sumak: a column the schema does not have is an error below them, and completion lists the ones it has. `db` is an instance for the picked database with the schema you export, and the last statement of the query is the one that is printed.

<!-- playground -->

Everything runs in your browser, with the build of sumak this site was made from. Nothing you write is sent anywhere, and no database runs the query.

The schema, the query and the database are in the address after the `#`, a part that browsers do not send to the server, so copying the address shares them. Code that came with an address runs only after you press Run, in a sandbox that cannot read this page or make a request and that is stopped after five seconds.

A query can import from `sumak`, `sumak/pg`, `sumak/mysql`, `sumak/sqlite`, `sumak/mssql` and `./schema`. Functions such as `count` come from the entry of the database, see the [import map](./import-map.md).
