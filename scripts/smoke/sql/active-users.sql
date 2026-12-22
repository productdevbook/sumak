SELECT id, name, count(*) OVER () AS total
FROM users
WHERE active = :active AND id > :after
ORDER BY id
