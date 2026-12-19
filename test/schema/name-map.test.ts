import { describe, expect, it } from "vitest"

import { camel, roundTrips, snake } from "../../src/schema/name-map.ts"

const keys: readonly (readonly [string, string])[] = [
  ["id", "id"],
  ["userId", "user_id"],
  ["createdAt", "created_at"],
  ["createdAt2", "created_at2"],
  ["address2Line", "address2_line"],
  ["HTTPServer", "http_server"],
  ["parseURLNow", "parse_url_now"],
  ["userID", "user_id"],
  ["a_b", "a_b"],
  ["aB", "a_b"],
  ["ABC", "abc"],
  ["x", "x"],
  ["xY", "x_y"],
  ["isActive", "is_active"],
  ["tenantId", "tenant_id"],
  ["deletedAt", "deleted_at"],
  ["firstName", "first_name"],
  ["lastLoginIp", "last_login_ip"],
  ["v1Api", "v1_api"],
  ["item10Count", "item10_count"],
  ["oAuthToken", "o_auth_token"],
  ["name", "name"],
  ["URL", "url"],
  ["myURL", "my_url"],
  ["emailVerifiedAt", "email_verified_at"],
  ["Capital", "capital"],
  ["camelCaseKey", "camel_case_key"],
  ["twoWordsHere", "two_words_here"],
  ["a1B2", "a1_b2"],
  ["snake_already", "snake_already"],
]

describe("snake()", () => {
  it.each(keys)("%s prints %s", (key, db) => {
    expect(snake(key)).toBe(db)
  })
})

describe("camel() and roundTrips()", () => {
  it.each([
    ["user_id", "userId", true],
    ["created_at", "createdAt", true],
    ["id", "id", true],
    ["created_at2", "createdAt2", true],
    ["a__b", "aB", false],
    ["_id", "Id", false],
    ["user_ID", "userID", false],
    ["Name", "Name", false],
  ] as const)("%s is %s, round trip %s", (db, key, ok) => {
    expect(camel(db)).toBe(key)
    expect(roundTrips(db)).toBe(ok)
  })
})
