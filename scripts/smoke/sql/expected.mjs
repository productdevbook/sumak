export const expected = {
  sent: [
    {
      sql: "SELECT id, name, count(*) OVER () AS total\nFROM users\nWHERE active = $1 AND id > $2\nORDER BY id",
      params: [true, 7],
    },
  ],
  name: "Ada",
  total: "bigint 1",
}
