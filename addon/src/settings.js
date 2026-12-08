/* Copyright (C) 2026 Wade J. Beckett
 * This file is part of MCP for Thunderbird, free software: you can redistribute
 * it and/or modify it under the terms of the GNU General Public License as
 * published by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version. It comes WITHOUT ANY WARRANTY; see LICENSE.
 * SPDX-License-Identifier: GPL-3.0-or-later */

// Settings live in storage.local under "settings". They are changed only
// from the add-on's own pages, never over MCP. The background changes
// them too, but only to follow what Thunderbird reports: excluded folders
// that were renamed or moved, the folders seen in accounts with excluded
// folders (knownFolders, exclusions.js) and accounts that were deleted.

import { fail } from "./errors.js";

export const STORAGE_KEY = "settings";

// Tool groups, in catalogue order (Shared contracts).
export const GROUPS = Object.freeze({
  read: Object.freeze(["mail_accounts", "mail_folders", "mail_search", "mail_read", "mail_thread", "mail_attachment", "mail_filter_suggest", "mail_tags"]),
  contacts: Object.freeze(["mail_contacts"]),
  organise: Object.freeze(["mail_mark", "mail_tag", "mail_move", "mail_archive"]),
  // Trash has a toggle of its own, so organising can be allowed without it.
  trash: Object.freeze(["mail_trash"]),
  compose: Object.freeze(["mail_draft", "mail_compose"]),
  send: Object.freeze(["mail_send"]),
});

// Catalogue order of the groups, as the host lists the tools.
const ORDER = ["read", "contacts", "organise", "trash", "compose", "send"];

export function groupOf(tool) {
  return ORDER.find((g) => GROUPS[g].includes(tool)) || null;
}

export const DEFAULTS = Object.freeze({
  accounts: Object.freeze({}),
  groups: Object.freeze({ read: true, organise: true, trash: false, compose: false, contacts: false }),
  send: Object.freeze({ enabled: false, allow: Object.freeze([]) }),
  attachmentDir: "",
  excludedFolders: Object.freeze([]),
  // Contacts: set once the user has read and accepted what the group shares.
  contactsConsent: false,
  excludeCollectedAddresses: true,
  // Most ids one mail_move, mail_archive or mail_trash call may act on; 0 is no cap.
  bulkActionCap: 10,
  // Capability level per AI app, by the name it reports; others get unknownClientCapability.
  clientCapabilities: Object.freeze({}),
  unknownClientCapability: "read",
  knownFolders: Object.freeze({}),
  // accountId -> the Gmail folder paths excluded for it automatically (exclusions.js).
  gmailAutoExcluded: Object.freeze({}),
  paused: false,
  setupDone: false,
  instance: "",
});

// Setup levels (spec §6).
export const LEVELS = Object.freeze({
  read_only: Object.freeze({ read: true, organise: false, trash: false, compose: false, contacts: false }),
  read_organise: Object.freeze({ read: true, organise: true, trash: false, compose: false, contacts: false }),
  read_organise_draft: Object.freeze({ read: true, organise: true, trash: false, compose: true, contacts: false }),
});

// CAPABILITY_BLOCKS maps each app capability level to the groups it may not use.
export const CAPABILITY_BLOCKS = Object.freeze({
  read: Object.freeze(["organise", "trash", "compose", "send"]),
  "read+organise": Object.freeze(["compose", "send"]),
  full: Object.freeze([]),
});

// clientCapabilityLevel gives an app's level: its own if listed, else the
// default for apps not listed. An unknown value reads as "read".
export function clientCapabilityLevel(client, s) {
  const listed = s.clientCapabilities || {};
  const level = Object.hasOwn(listed, client) ? listed[client] : s.unknownClientCapability;
  return Object.hasOwn(CAPABILITY_BLOCKS, level) ? level : "read";
}

export function sendEnabled(s) {
  return Boolean(s.send && s.send.enabled && Array.isArray(s.send.allow) && s.send.allow.length > 0);
}

// enabledTools lists the tools the settings allow, in catalogue order.
// mail_send needs direct send on and a non-empty allowlist; the background
// also drops it while the messages.send permission is not granted.
export function enabledTools(s) {
  const out = [];
  for (const g of ORDER) {
    const on = g === "send" ? sendEnabled(s) : Boolean(s.groups && s.groups[g]);
    if (on) out.push(...GROUPS[g]);
  }
  return out;
}

function newInstance() {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

function plain(v) {
  return JSON.parse(JSON.stringify(v));
}

// merge applies a patch: top-level fields replace, groups and send merge.
function merge(base, patch = {}) {
  const out = { ...plain(base), ...plain(patch) };
  out.groups = { ...base.groups, ...(patch.groups || {}) };
  out.send = { ...base.send, ...(patch.send || {}) };
  return out;
}

// seedSettings reads settings-seed.json from the add-on package: the
// initial settings of an end-to-end test build. A release build carries
// the file with an empty object (packaging/build-xpi.mjs and
// packaging/check.sh hold it to that, ruling R2), so nothing is seeded there.
async function seedSettings() {
  try {
    const res = await globalThis.fetch(globalThis.messenger.runtime.getURL("settings-seed.json"));
    if (!res || !res.ok) return null;
    const v = await res.json();
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// load and save run one at a time, so concurrent first loads agree on
// one instance id and concurrent saves do not lose each other's changes.
// Each of the add-on's pages (background, options, setup) has its own
// copy of this module, so the queue alone orders only one page's calls:
// every load and save also holds the Web Lock named after the storage key,
// which all the add-on's pages share (they have one origin). Without Web
// Locks only the queue orders them.
let queue = Promise.resolve();

const locks = () => (globalThis.navigator && globalThis.navigator.locks) || null;

function serial(fn) {
  const locked = () => {
    const l = locks();
    return l ? l.request(STORAGE_KEY, () => fn()) : fn();
  };
  const next = queue.then(locked, locked);
  queue = next.catch(() => {});
  return next;
}

// normaliseExcluded strips trailing slashes and refuses entries that name
// no folder (an empty or root path) or no account.
export function normaliseExcluded(list) {
  if (!Array.isArray(list)) fail("invalid_argument", "Excluded folders must be a list.");
  return list.map((ex) => {
    const accountId = ex && ex.accountId;
    const path = ex && typeof ex.path === "string" ? ex.path.replace(/\/+$/, "") : "";
    if (typeof accountId !== "string" || accountId === "" || path === "") {
      fail("invalid_argument", "An excluded folder needs an account and a folder path.");
    }
    return { accountId, path };
  });
}

async function loadNow() {
  const local = globalThis.messenger.storage.local;
  const stored = (await local.get(STORAGE_KEY))[STORAGE_KEY];
  let s;
  let dirty = false;
  if (stored && typeof stored === "object") {
    s = merge(DEFAULTS, stored);
  } else {
    s = merge(DEFAULTS, (await seedSettings()) || {});
    dirty = true;
  }
  if (typeof s.instance !== "string" || !/^[0-9a-f]{32}$/.test(s.instance)) {
    s.instance = newInstance();
    dirty = true;
  }
  if (dirty) await local.set({ [STORAGE_KEY]: s });
  return s;
}

export function load() {
  return serial(loadNow);
}

async function saveNow(current, patch) {
  const s = merge(current, patch);
  if (patch && "excludedFolders" in patch) s.excludedFolders = normaliseExcluded(patch.excludedFolders);
  s.instance = current.instance;
  await globalThis.messenger.storage.local.set({ [STORAGE_KEY]: s });
  return s;
}

export function save(patch) {
  return serial(async () => saveNow(await loadNow(), patch));
}

// update saves the patch that fn(current settings) returns, in the same
// turn as the load, so a change made meanwhile, in this page or another
// (serial), is not lost. fn returning
// null saves nothing. It resolves to the settings now stored.
export function update(fn) {
  return serial(async () => {
    const current = await loadNow();
    const patch = fn(current);
    return patch ? saveNow(current, patch) : current;
  });
}
