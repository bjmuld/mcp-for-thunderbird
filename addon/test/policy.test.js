/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS } from "../src/settings.js";
import { check, assertFolderAllowed, isExcluded, UNSEEN_MESSAGE } from "../src/policy.js";
import { encodeId } from "../src/ids.js";

const base = {
  ...DEFAULTS,
  unknownClientCapability: "full",
  accounts: { a1: true, a2: true, off: false },
  excludedFolders: [{ accountId: "a1", path: "Private" }],
  instance: "0".repeat(32),
};
const s = (patch = {}) => ({ ...base, ...patch });

test("paused beats everything", () => {
  const paused = s({ paused: true, groups: { read: false, organise: false, compose: false, contacts: false } });
  for (const [tool, args] of [
    ["mail_search", { account: "off", folder: "Private" }],
    ["mail_read", { id: encodeId("a1", "Private", "x@y") }],
    ["mail_send", {}],
    ["mail_bogus", {}],
  ]) {
    assert.throws(() => check(tool, args, paused), { code: "paused", message: "Paused by the user in Thunderbird" });
  }
});

test("an account sent to mail_contacts is refused before it is checked", () => {
  const on = s({ groups: { ...DEFAULTS.groups, contacts: true } });
  for (const account of ["a1", "off", "unknown", "", 5]) {
    assert.throws(() => check("mail_contacts", { query: "x", account }, on), { code: "invalid_argument", message: /whole profile/ });
  }
  check("mail_contacts", { query: "x" }, on);
});

test("an account sent to mail_tags is refused before it is checked", () => {
  for (const account of ["a1", "off", "unknown", "", 5]) {
    assert.throws(() => check("mail_tags", { account }, s()), { code: "invalid_argument", message: "mail_tags takes no account: tags belong to the whole profile, not to one account." });
  }
  check("mail_tags", {}, s());
});

test("a disabled account gives not_enabled", () => {
  assert.throws(() => check("mail_folders", { account: "off" }, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_folders", { account: "unknown" }, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_read", { id: encodeId("off", "INBOX", "x@y") }, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_mark", { ids: [encodeId("a1", "INBOX", "x@y"), encodeId("off", "INBOX", "z@y")] }, s()), {
    code: "not_enabled",
  });
  check("mail_folders", { account: "a1" }, s());
  check("mail_read", { id: encodeId("a2", "INBOX", "x@y") }, s());
});

test("a folder excluded by exact path and by subfolder gives excluded", () => {
  assert.equal(isExcluded("a1", "Private", s()), true);
  assert.equal(isExcluded("a1", "Private/Sub/Deeper", s()), true);
  assert.equal(isExcluded("a1", "PrivateNot", s()), false);
  assert.equal(isExcluded("a2", "Private", s()), false);
  assert.throws(() => assertFolderAllowed("a1", "Private", s()), { code: "excluded" });
  assert.throws(() => assertFolderAllowed("a1", "Private/Sub", s()), { code: "excluded" });
  assertFolderAllowed("a1", "INBOX", s());

  assert.throws(() => check("mail_read", { id: encodeId("a1", "Private/Sub", "x@y") }, s()), { code: "excluded" });
  assert.throws(() => check("mail_search", { account: "a1", folder: "Private" }, s()), { code: "excluded" });
  assert.throws(() => check("mail_move", { account: "a1", ids: [encodeId("a1", "INBOX", "x@y")], folder: "Private/Sub" }, s()), {
    code: "excluded",
  });
  check("mail_search", { account: "a2", folder: "Private" }, s());
});

test("with one enabled account a bare folder is checked against it", () => {
  const one = s({ accounts: { a1: true } });
  assert.throws(() => check("mail_search", { folder: "Private" }, one), { code: "excluded" });
});

test("a bare folder with two or more enabled accounts is invalid_argument", () => {
  assert.throws(() => check("mail_search", { folder: "INBOX" }, s()), {
    code: "invalid_argument",
    message: "Name the account for this folder.",
  });
});

test("an account that differs from an id's account is refused", () => {
  const msg = "Moving mail between accounts is not allowed.";
  assert.throws(() => check("mail_move", { account: "a2", ids: [encodeId("a1", "INBOX", "x@y")], folder: "INBOX" }, s()), {
    code: "refused",
    message: msg,
  });
  assert.throws(() => check("mail_read", { account: "a2", id: encodeId("a1", "INBOX", "x@y") }, s()), { code: "refused", message: msg });
  assert.throws(
    () => check("mail_move", { ids: [encodeId("a1", "INBOX", "x@y"), encodeId("a2", "INBOX", "z@y")], folder: "INBOX" }, s()),
    { code: "refused", message: msg },
  );
  check("mail_move", { account: "a1", ids: [encodeId("a1", "INBOX", "x@y")], folder: "Archive" }, s());
});

test("a reply or forward may name another account to write from than the id's", () => {
  const on = s({ groups: { ...DEFAULTS.groups, compose: true } });
  const id = encodeId("a1", "INBOX", "x@y");
  for (const tool of ["mail_draft", "mail_compose"]) {
    check(tool, { kind: "reply", id, account: "a2" }, on);
    // both accounts must still be enabled, and the id's folder allowed
    assert.throws(() => check(tool, { kind: "reply", id, account: "off" }, on), { code: "not_enabled" });
    assert.throws(() => check(tool, { kind: "reply", id: encodeId("off", "INBOX", "x@y"), account: "a2" }, on), { code: "not_enabled" });
    assert.throws(() => check(tool, { kind: "forward", id: encodeId("a1", "Private", "x@y"), account: "a2" }, on), { code: "excluded" });
  }
});

test("a target folder is checked against the ids' account even with no account given", () => {
  assert.throws(() => check("mail_move", { ids: [encodeId("a1", "INBOX", "x@y")], folder: "Private/Sub" }, s()), { code: "excluded" });
  check("mail_move", { ids: [encodeId("a2", "INBOX", "x@y")], folder: "Private" }, s());
});

test("wrong-typed id, ids, folder or account fail closed", () => {
  for (const args of [
    { id: 5 },
    { id: null },
    { ids: "m1.abc" },
    { ids: [5] },
    { ids: {} },
    { folder: 3, account: "a1" },
    { folder: ["Private"], account: "a1" },
    { account: 1 },
  ]) {
    assert.throws(() => check("mail_read", args, s()), { code: "invalid_argument" }, JSON.stringify(args));
  }
});

test("exclusion paths are compared without trailing slashes; a root exclusion excludes the account", () => {
  const t = s({ excludedFolders: [{ accountId: "a1", path: "Private/" }, { accountId: "a2", path: "/" }] });
  assert.equal(isExcluded("a1", "Private", t), true);
  assert.equal(isExcluded("a1", "Private/", t), true);
  assert.equal(isExcluded("a1", "Private/x", t), true);
  assert.equal(isExcluded("a2", "INBOX", t), true);
});

test("a disabled group gives not_enabled", () => {
  assert.throws(() => check("mail_draft", {}, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_contacts", { query: "x" }, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_mark", { ids: [] }, s({ groups: { ...DEFAULTS.groups, organise: false } })), { code: "not_enabled" });
  assert.throws(() => check("mail_search", {}, s({ groups: { ...DEFAULTS.groups, read: false } })), { code: "not_enabled" });
  check("mail_draft", {}, s({ groups: { ...DEFAULTS.groups, compose: true } }));
});

test("mail_send needs direct send on and a non-empty allowlist", () => {
  assert.throws(() => check("mail_send", {}, s()), { code: "not_enabled" });
  assert.throws(() => check("mail_send", {}, s({ send: { enabled: true, allow: [] } })), { code: "not_enabled" });
  check("mail_send", {}, s({ send: { enabled: true, allow: ["x@y.test"] } }));
});

test("a forged id is invalid_argument", () => {
  assert.throws(() => check("mail_read", { id: "m2.abc" }, s()), { code: "invalid_argument" });
  assert.throws(() => check("mail_mark", { ids: ["m1.!!"] }, s()), { code: "invalid_argument" });
});

test("in an account with a folders-seen list, a folder not in it is excluded with its own message", () => {
  const seen = s({ knownFolders: { a1: { INBOX: 0, Private: 0 } } });
  assert.equal(isExcluded("a1", "Legal 2026", seen), true);
  assert.equal(isExcluded("a1", "INBOX", seen), false);
  assert.equal(isExcluded("a2", "Legal 2026", seen), false, "an account without a list");
  assert.throws(() => assertFolderAllowed("a1", "Legal 2026", seen), { code: "excluded", message: UNSEEN_MESSAGE });
  assert.throws(() => assertFolderAllowed("a1", "Private", seen), { code: "excluded", message: "This folder is excluded in MCP for Thunderbird settings." });
  assert.throws(() => check("mail_read", { id: encodeId("a1", "Legal 2026", "x@y") }, seen), { code: "excluded" });
  assert.throws(() => check("mail_search", { account: "a1", folder: "Legal 2026" }, seen), { code: "excluded" });
  check("mail_search", { account: "a1", folder: "INBOX" }, seen);
});

test("mail_trash needs the trash group; the other organise tools need only organise", () => {
  const id = encodeId("a1", "INBOX", "x@y");
  const noTrash = s({ groups: { ...DEFAULTS.groups, organise: true, trash: false } });
  assert.throws(() => check("mail_trash", { ids: [id] }, noTrash), { code: "not_enabled", message: /trash/ });
  for (const tool of ["mail_mark", "mail_tag", "mail_move", "mail_archive"]) check(tool, { ids: [id] }, noTrash);
  check("mail_trash", { ids: [id] }, s({ groups: { ...DEFAULTS.groups, trash: true } }));
});

test("an app's capability level limits the groups it may use", () => {
  const id = encodeId("a1", "INBOX", "x@y");
  const all = { ...DEFAULTS.groups, organise: true, trash: true, compose: true, contacts: true };
  const send = { enabled: true, allow: ["x@y.test"] };
  const at = (level, extra = {}) => s({ groups: all, send, clientCapabilities: { "claude-desktop": level }, ...extra });
  const refused = (tool, args, settings, client, group, level) =>
    assert.throws(() => check(tool, args, settings, client), {
      code: "not_enabled",
      message: `The ${group} tools are not available to this AI app. Its capability level is ${level}; change it in MCP for Thunderbird options.`,
    });

  refused("mail_trash", { ids: [id] }, at("read"), "claude-desktop", "trash", "read");
  refused("mail_mark", { ids: [id] }, at("read"), "claude-desktop", "organise", "read");
  refused("mail_draft", {}, at("read"), "claude-desktop", "compose", "read");
  refused("mail_send", {}, at("read"), "claude-desktop", "send", "read");
  check("mail_read", { id }, at("read"), "claude-desktop");
  check("mail_contacts", { query: "x" }, at("read"), "claude-desktop");
  check("mail_filter_suggest", { account: "a1" }, at("read"), "claude-desktop");

  refused("mail_send", {}, at("read+organise"), "claude-desktop", "send", "read+organise");
  refused("mail_draft", {}, at("read+organise"), "claude-desktop", "compose", "read+organise");
  check("mail_trash", { ids: [id] }, at("read+organise"), "claude-desktop");
  check("mail_mark", { ids: [id] }, at("read+organise"), "claude-desktop");

  check("mail_trash", { ids: [id] }, at("full"), "claude-desktop");
  check("mail_send", {}, at("full"), "claude-desktop");
  // full adds nothing the groups do not allow
  assert.throws(() => check("mail_trash", { ids: [id] }, at("full", { groups: { ...all, trash: false } }), "claude-desktop"), { message: /turned off/ });
});

test("an app not listed gets unknownClientCapability", () => {
  const id = encodeId("a1", "INBOX", "x@y");
  const groups = { ...DEFAULTS.groups, trash: true };
  assert.throws(() => check("mail_trash", { ids: [id] }, s({ groups, unknownClientCapability: "read" }), "other"), { code: "not_enabled", message: /capability level is read;/ });
  assert.throws(() => check("mail_trash", { ids: [id] }, s({ groups, unknownClientCapability: DEFAULTS.unknownClientCapability }), undefined), { code: "not_enabled", message: /capability level is read;/ });
  check("mail_trash", { ids: [id] }, s({ groups, unknownClientCapability: "full" }), "other");
});
