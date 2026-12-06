import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assertSafeAbsPath,
  redactEnv,
  validateDbName,
  validateOwner,
  validateWebBase,
  validateWebRoot,
} from "../dist/guards.js";

const BASE = "/var/www";

test("validateWebRoot accepts normal FastPanel roots (trailing slash stripped)", () => {
  assert.equal(validateWebRoot("/var/www/www-root/data/www/example.com", BASE), "/var/www/www-root/data/www/example.com");
  assert.equal(validateWebRoot("/var/www/u1/data/www/shop.example.com/public/", BASE), "/var/www/u1/data/www/shop.example.com/public");
  assert.equal(validateWebRoot("/var/www/u@x+y/data", BASE), "/var/www/u@x+y/data");
});

test("validateWebRoot rejects paths outside or equal to the base", () => {
  for (const p of ["/etc", "/root/.ssh", "/var/www", "/var/www/", "/var/wwwx/a", "/home/u/www", "/"]) {
    assert.throws(() => validateWebRoot(p, BASE), /FASTPANEL_WEB_BASE|absolute/, p);
  }
});

test("validateWebRoot rejects traversal, relative, unsafe chars and option-like segments", () => {
  for (const p of [
    "var/www/a",
    "/var/www/a/../../etc",
    "/var/www/./a",
    "/var/www//a",
    "/var/www/a b",
    "/var/www/a;rm -rf /",
    "/var/www/$(id)",
    "/var/www/`id`",
    "/var/www/a:b",
    "/var/www/-rf",
    "/var/www/a/-e",
    "/var/www/a\nb",
  ]) {
    assert.throws(() => validateWebRoot(p, BASE), undefined, JSON.stringify(p));
  }
});

test("validateWebRoot honours a custom base", () => {
  assert.equal(validateWebRoot("/srv/sites/a/www", "/srv/sites"), "/srv/sites/a/www");
  assert.throws(() => validateWebRoot("/var/www/a", "/srv/sites"), /FASTPANEL_WEB_BASE/);
});

test("validateWebBase refuses '/' and relative values", () => {
  assert.throws(() => validateWebBase("/"), /must not be '\/'/);
  assert.throws(() => validateWebBase("///"), /must not be '\/'/);
  assert.throws(() => validateWebBase("var/www"), /absolute/);
  assert.equal(validateWebBase("/var/www/"), "/var/www");
});

test("assertSafeAbsPath is syntax-only (no base)", () => {
  assert.equal(assertSafeAbsPath("/home/x/www"), "/home/x/www");
  assert.throws(() => assertSafeAbsPath("/home/-x"));
});

test("validateOwner", () => {
  for (const u of ["www-root", "user_1", "_svc", "a", "machine$"]) assert.equal(validateOwner(u), u);
  for (const u of ["-R", "root:root", "a b", "Admin", "1abc", "", "a/b", "x".repeat(33), "$(id)"]) {
    assert.throws(() => validateOwner(u), undefined, u);
  }
});

test("validateDbName", () => {
  for (const n of ["shop", "wp_db1", "a$b", "my-db.v2", "_x"]) assert.equal(validateDbName(n), n);
  for (const n of ["-e", "--defaults-file=/x", "a/b", "../x", "", "a b", "a;b", ".hidden"]) {
    assert.throws(() => validateDbName(n), undefined, n);
  }
});

test("redactEnv keeps names, hides values", () => {
  assert.deepEqual(redactEnv(["DB_PASSWORD=hunter2", "APP_ENV=prod", "EMPTY=", "NOEQ", ""]), [
    "DB_PASSWORD=***",
    "APP_ENV=***",
    "EMPTY=***",
    "***",
    "",
  ]);
  assert.equal(redactEnv(undefined), undefined);
  assert.ok(!JSON.stringify(redactEnv(["K=a=b=secret"])).includes("secret"));
});
