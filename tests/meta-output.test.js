"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("proxy does not inject Claude Code task-status instructions", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "lib", "app.js"), "utf8");
  assert.doesNotMatch(source, /TASK_STATUS_SYSTEM_TEXT/);
  assert.doesNotMatch(source, /Task completato/);
});

