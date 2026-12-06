/**
 * Unit & Concurrency Tests for scripts/rebuild-faculty-directory.mjs (Step 2).
 * Uses an in-memory Firestore transaction simulator with read-set conflict
 * detection and hookable concurrency injection (no production Firestore access).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import {
  SAFE_DOC_BYTE_LIMIT,
  MAX_FACULTIES_PER_DOC,
  SafetyError,
  RebuildInProgressError,
  RebuildLockLostError,
  buildDirectoryPayload,
  acquireRebuildLock,
  renewRebuildLease,
  publishDirectoryManifest,
  reconcilePendingBatch,
  releaseRebuildLock,
  rebuildCampusDirectory,
  reconcileCampusDirectory,
  verifyCampusDirectory,
  repairCampusDirectory,
  validateCliSafety,
  validateSafeDocByteLimit,
  validateMaxFacultiesPerDoc,
} from "../scripts/rebuild-faculty-directory.mjs";

function clone(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val));
}

function setByFieldPath(obj, segments, value) {
  let cur = obj;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (!cur[seg] || typeof cur[seg] !== "object") cur[seg] = {};
    cur = cur[seg];
  }
  if (value && value.__isDelete === true) {
    delete cur[segments[segments.length - 1]];
  } else {
    cur[segments[segments.length - 1]] = clone(value);
  }
}

function createInMemoryDb(initialDocs = {}) {
  const store = new Map();
  const versions = new Map();
  for (const [k, v] of Object.entries(initialDocs)) {
    store.set(k, clone(v));
    versions.set(k, 1);
  }

  let onBeforeTxCommit = null;

  function makeDocRef(docPath) {
    return {
      id: docPath.split("/").pop(),
      path: docPath,
      collection: (sub) => makeColRef(`${docPath}/${sub}`),
      get: async () => {
        const val = store.get(docPath);
        return {
          id: docPath.split("/").pop(),
          ref: makeDocRef(docPath),
          exists: val !== undefined,
          data: () => clone(val),
        };
      },
      set: async (data) => {
        store.set(docPath, clone(data));
        versions.set(docPath, (versions.get(docPath) || 0) + 1);
      },
    };
  }

  function makeColRef(colPath) {
    let limitNum = Infinity;
    let ordered = false;
    let startAfterVal = null;

    const queryObj = {
      orderBy: () => {
        ordered = true;
        return queryObj;
      },
      startAfter: (val) => {
        startAfterVal = val;
        return queryObj;
      },
      limit: (n) => {
        limitNum = n;
        return queryObj;
      },
      get: async () => {
        const prefix = `${colPath}/`;
        let entries = [];
        for (const [k, v] of store.entries()) {
          if (k.startsWith(prefix)) {
            const rest = k.slice(prefix.length);
            if (!rest.includes("/")) {
              entries.push([rest, k, v]);
            }
          }
        }
        if (ordered) entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        if (startAfterVal !== null) entries = entries.filter(([id]) => id > startAfterVal);
        if (Number.isFinite(limitNum)) entries = entries.slice(0, limitNum);
        const docs = entries.map(([id, fullPath, v]) => ({
          id,
          ref: makeDocRef(fullPath),
          exists: true,
          data: () => clone(v),
        }));
        return { empty: docs.length === 0, docs };
      },
    };

    return {
      doc: (id) => makeDocRef(`${colPath}/${id}`),
      orderBy: queryObj.orderBy,
      startAfter: queryObj.startAfter,
      limit: queryObj.limit,
      get: queryObj.get,
    };
  }

  return {
    store,
    versions,
    setOnBeforeTxCommit(fn) {
      onBeforeTxCommit = fn;
    },
    collection: (name) => makeColRef(name),
    async runTransaction(fn) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const readVersions = new Map();
        const writes = [];
        const tx = {
          get: async (target) => {
            if (typeof target.limit === "function" || typeof target.orderBy === "function") {
              // Query inside tx (e.g., pendingCol.limit(1))
              const snap = await target.get();
              return snap;
            }
            readVersions.set(target.path, versions.get(target.path) || 0);
            const val = store.get(target.path);
            return {
              id: target.id,
              ref: target,
              exists: val !== undefined,
              data: () => clone(val),
            };
          },
          set: (ref, data) => {
            writes.push({ type: "set", path: ref.path, data: clone(data) });
          },
          update: (ref, fieldOrObj, maybeVal) => {
            if (fieldOrObj instanceof FieldPath) {
              const segments = fieldOrObj.segments || fieldOrObj._segments || String(fieldOrObj).split(".");
              const isDel = Boolean(
                maybeVal && typeof maybeVal.isEqual === "function" && maybeVal.isEqual(FieldValue.delete())
              );
              writes.push({
                type: "updateFieldPath",
                path: ref.path,
                segments,
                value: isDel ? { __isDelete: true } : clone(maybeVal),
              });
            } else {
              writes.push({ type: "updateObj", path: ref.path, data: clone(fieldOrObj) });
            }
          },
          delete: (ref) => {
            writes.push({ type: "delete", path: ref.path });
          },
        };

        const result = await fn(tx);

        if (onBeforeTxCommit) {
          const hook = onBeforeTxCommit;
          onBeforeTxCommit = null;
          await hook();
        }

        // Optimistic conflict check against all read doc versions
        let conflict = false;
        for (const [p, v] of readVersions.entries()) {
          if ((versions.get(p) || 0) !== v) {
            conflict = true;
            break;
          }
        }
        if (conflict) {
          continue;
        }

        for (const w of writes) {
          if (w.type === "set") {
            store.set(w.path, w.data);
          } else if (w.type === "updateObj") {
            const existing = store.get(w.path) || {};
            store.set(w.path, { ...existing, ...w.data });
          } else if (w.type === "updateFieldPath") {
            const existing = store.get(w.path) || {};
            setByFieldPath(existing, w.segments, w.value);
            store.set(w.path, existing);
          } else if (w.type === "delete") {
            store.delete(w.path);
          }
          versions.set(w.path, (versions.get(w.path) || 0) + 1);
        }

        return result;
      }
      const err = new Error("ABORTED: Too much contention on transaction");
      err.code = "ABORTED";
      throw err;
    },
  };
}

test("fencing - blocks concurrent active rebuild and allows takeover after lease expiry or forceTakeover", async () => {
  const db = createInMemoryDb();
  let t = 1_000_000;

  const lock1 = await acquireRebuildLock("vit-ap", {
    db,
    rebuildId: "rb-1",
    leaseMs: 300_000,
    now: () => t,
  });
  assert.equal(lock1.lockEpoch, 1);

  await assert.rejects(
    () =>
      acquireRebuildLock("vit-ap", {
        db,
        rebuildId: "rb-2",
        leaseMs: 300_000,
        now: () => t + 10_000,
      }),
    RebuildInProgressError
  );

  // Lease expired -> takeover succeeds and increments lockEpoch
  const lock2 = await acquireRebuildLock("vit-ap", {
    db,
    rebuildId: "rb-2",
    leaseMs: 300_000,
    now: () => t + 300_001,
  });
  assert.equal(lock2.lockEpoch, 2);

  // Stale rb-1 cannot publish manifest or release rb-2's lock
  const payload1 = buildDirectoryPayload("vit-ap", {}, "rb-1", t);
  await assert.rejects(
    () => publishDirectoryManifest("vit-ap", "rb-1", payload1, { db }),
    RebuildLockLostError
  );
  await assert.rejects(
    () => releaseRebuildLock("vit-ap", "rb-1", { db }),
    RebuildLockLostError
  );

  // Force takeover works even before lease expiry
  const lock3 = await acquireRebuildLock("vit-ap", {
    db,
    rebuildId: "rb-3",
    forceTakeover: true,
    now: () => t + 300_050,
  });
  assert.equal(lock3.lockEpoch, 3);
});

test("pendingEpoch + final lock release prevents missed mutation", async () => {
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.0, reviewCount: 5 },
  });

  await acquireRebuildLock("vit-ap", { db, rebuildId: "rb-1", now: () => 1000 });
  const payload = buildDirectoryPayload(
    "vit-ap",
    { f1: { id: "f1", name: "Prof A", avgRating: 4.0, reviewCount: 5 } },
    "rb-1",
    1000
  );
  await publishDirectoryManifest("vit-ap", "rb-1", payload, { db });

  // Simulate concurrent writer registering pending/f1 + incrementing pendingEpoch
  // right before releaseRebuildLock commits
  db.setOnBeforeTxCommit(async () => {
    db.store.set("campuses/vit-ap/faculties/f1", { name: "Prof A", avgRating: 4.5, reviewCount: 6 });
    db.store.set("campuses/vit-ap/meta/directoryRebuild/pending/f1", {
      facultyId: "f1",
      markedAtMs: 1005,
    });
    const cur = db.store.get("campuses/vit-ap/meta/directoryRebuild");
    db.store.set("campuses/vit-ap/meta/directoryRebuild", {
      ...cur,
      pendingEpoch: (cur.pendingEpoch || 0) + 1,
    });
    db.versions.set(
      "campuses/vit-ap/meta/directoryRebuild",
      (db.versions.get("campuses/vit-ap/meta/directoryRebuild") || 0) + 1
    );
  });

  const rel1 = await releaseRebuildLock("vit-ap", "rb-1", { db });
  assert.equal(rel1.released, false);
  assert.equal(db.store.get("campuses/vit-ap/meta/directoryRebuild").active, true);

  // Now reconcile pending/f1 and release
  const rec = await reconcilePendingBatch("vit-ap", "rb-1", { db });
  assert.equal(rec.reconciled, 1);
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating,
    4.5
  );

  const rel2 = await releaseRebuildLock("vit-ap", "rb-1", { db });
  assert.equal(rel2.released, true);
  assert.equal(db.store.get("campuses/vit-ap/meta/directoryRebuild").active, false);
});

test("pending-marker deletion race - concurrent marker update forces retry instead of silent loss", async () => {
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f.dot": { name: "Prof Dot", avgRating: 3.0, reviewCount: 1 },
    "campuses/vit-ap/meta/directoryRebuild/pending/f.dot": { facultyId: "f.dot", markedAtMs: 100 },
  });

  await acquireRebuildLock("vit-ap", { db, rebuildId: "rb-1", now: () => 1000 });
  const payload = buildDirectoryPayload(
    "vit-ap",
    { "f.dot": { id: "f.dot", name: "Prof Dot", avgRating: 3.0, reviewCount: 1 } },
    "rb-1",
    1000
  );
  await publishDirectoryManifest("vit-ap", "rb-1", payload, { db });

  // Inject concurrent update to pending/f.dot + faculty doc after tx.get()
  db.setOnBeforeTxCommit(async () => {
    db.store.set("campuses/vit-ap/faculties/f.dot", {
      name: "Prof Dot",
      avgRating: 5.0,
      reviewCount: 2,
    });
    db.store.set("campuses/vit-ap/meta/directoryRebuild/pending/f.dot", {
      facultyId: "f.dot",
      markedAtMs: 200,
    });
    db.versions.set(
      "campuses/vit-ap/meta/directoryRebuild/pending/f.dot",
      (db.versions.get("campuses/vit-ap/meta/directoryRebuild/pending/f.dot") || 0) + 1
    );
  });

  const rec = await reconcilePendingBatch("vit-ap", "rb-1", { db });
  assert.equal(rec.reconciled, 1);
  // Retried transaction applied the latest 5.0 rating (and preserved dotted key safely via FieldPath)
  const entry = db.store.get("campuses/vit-ap/meta/directory").faculties["f.dot"];
  assert.equal(entry.avgRating, 5.0);
  assert.equal(entry.reviewCount, 2);
  assert.equal(db.store.has("campuses/vit-ap/meta/directoryRebuild/pending/f.dot"), false);
});

test("bounded batches & abandoned rebuild recovery preserves and reconciles leftover pending markers", async () => {
  const docs = {
    "campuses/vit-b/meta/directory": {
      schemaVersion: 1,
      campusSlug: "vit-b",
      generation: "old-gen",
      chunked: false,
      faculties: { f0: { id: "f0", name: "Old", avgRating: 2.0, reviewCount: 1 } },
    },
    "campuses/vit-b/meta/directoryRebuild": {
      active: true,
      rebuildId: "abandoned-rb",
      lockEpoch: 1,
      pendingEpoch: 30,
      startedAtMs: 1000,
      leaseExpiresAtMs: 2000,
      directoryGeneration: "old-gen",
    },
  };

  for (let i = 0; i < 30; i += 1) {
    const id = `f${String(i).padStart(2, "0")}`;
    docs[`campuses/vit-b/faculties/${id}`] = { name: `Prof ${id}`, avgRating: 4.2, reviewCount: i + 1 };
    docs[`campuses/vit-b/meta/directoryRebuild/pending/${id}`] = { facultyId: id, markedAtMs: 1500 };
  }

  const db = createInMemoryDb(docs);
  const res = await rebuildCampusDirectory("vit-b", {
    db,
    batchSize: 25,
    now: () => 5000, // after abandoned leaseExpiresAtMs
    rebuildId: "recovery-rb",
  });

  assert.equal(res.lockEpoch, 2);
  assert.equal(res.facultyCount, 30);
  assert.equal(res.reconciledPending, 30);
  assert.equal(db.store.get("campuses/vit-b/meta/directoryRebuild").active, false);
  assert.equal(db.store.get("campuses/vit-b/meta/directory").generation, "recovery-rb");
});

test("700 KB threshold triggers deterministic chunking fallback only when exceeded", () => {
  const small = { f1: { id: "f1", name: "Small", avgRating: 4.5, reviewCount: 3 } };
  const single = buildDirectoryPayload("vit-ap", small, "gen-1", 1000);
  assert.equal(single.chunked, false);
  assert.equal(single.chunks.length, 0);

  // Construct > 700 KB synthetic dataset
  const large = {};
  const pad = "x".repeat(900);
  for (let i = 0; i < 950; i += 1) {
    const id = `fac_${i}`;
    large[id] = { id, name: `${id}_${pad}`, department: "CSE", avgRating: 4.0, reviewCount: 1 };
  }
  const chunked = buildDirectoryPayload("vit-c", large, "gen-2", 1000);
  assert.equal(chunked.chunked, true);
  assert.ok(chunked.manifest.chunkCount >= 2);
  for (const chunk of chunked.chunks) {
    assert.ok(chunk.byteSize <= SAFE_DOC_BYTE_LIMIT);
  }
});

test("CLI & dry-run safety - enforces fail-closed rules and never writes in dry-run", async () => {
  // Missing all flags -> fail closed
  assert.throws(() => validateCliSafety({}, {}), SafetyError);

  // Conflicting flags -> fail closed
  assert.throws(
    () => validateCliSafety({ isEmulator: true, confirmProduction: true }, { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8086" }),
    SafetyError
  );
  assert.throws(
    () => validateCliSafety({ measureOnly: true, dryRun: true }, {}),
    SafetyError
  );
  assert.throws(
    () => validateCliSafety({ measureOnly: true, confirmProduction: true }, {}),
    SafetyError
  );

  // --emulator without FIRESTORE_EMULATOR_HOST -> fail closed (prevents silent prod write)
  assert.throws(() => validateCliSafety({ isEmulator: true }, {}), SafetyError);

  // --confirm-production with FIRESTORE_EMULATOR_HOST -> fail closed (ambiguous env)
  assert.throws(
    () => validateCliSafety({ confirmProduction: true }, { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8086" }),
    SafetyError
  );

  // Valid emulator write
  assert.deepEqual(
    validateCliSafety({ isEmulator: true }, { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8086" }),
    { mode: "rebuild", dryRun: false, allowWrites: true, target: "emulator-write" }
  );

  // Valid production write
  assert.deepEqual(
    validateCliSafety({ confirmProduction: true }, {}),
    { mode: "rebuild", dryRun: false, allowWrites: true, target: "production-write" }
  );

  // --dry-run never allows writes even with --confirm-production
  assert.deepEqual(
    validateCliSafety({ dryRun: true, confirmProduction: true }, {}),
    { mode: "rebuild", dryRun: true, allowWrites: false }
  );
  assert.deepEqual(
    validateCliSafety({ reconcile: true, dryRun: true, confirmProduction: true }, {}),
    { mode: "reconcile", dryRun: true, allowWrites: false }
  );
  assert.deepEqual(
    validateCliSafety({ verify: true, repair: true, dryRun: true, confirmProduction: true }, {}),
    { mode: "repair", dryRun: true, allowWrites: false }
  );

  // --verify alone is read-only; --repair requires explicit auth unless --dry-run
  assert.deepEqual(validateCliSafety({ verify: true }, {}), { mode: "verify", allowWrites: false });
  assert.throws(() => validateCliSafety({ repair: true }, {}), SafetyError);
  assert.throws(() => validateCliSafety({ verify: true, repair: true }, {}), SafetyError);
  assert.throws(() => validateCliSafety({ reconcile: true }, {}), SafetyError);
  assert.throws(() => validateCliSafety({ reconcile: true, verify: true }, {}), SafetyError);
  assert.throws(() => validateCliSafety({ measureOnly: true, verify: true }, {}), SafetyError);

  // rebuildCampusDirectory with dryRun: true performs zero Firestore writes
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.5, reviewCount: 2 },
  });
  const res = await rebuildCampusDirectory("vit-ap", { db, dryRun: true });
  assert.equal(res.dryRun, true);
  assert.equal(res.facultyCount, 1);
  assert.equal(db.store.has("campuses/vit-ap/meta/directory"), false);
  assert.equal(db.store.has("campuses/vit-ap/meta/directoryRebuild"), false);
});

test("lease renewal - extends active lease, rejects expired lease, rejects stale owner", async () => {
  const db = createInMemoryDb();
  let t = 1_000_000;

  const lock1 = await acquireRebuildLock("vit-ap", {
    db,
    rebuildId: "rb-1",
    leaseMs: 300_000,
    now: () => t,
  });

  // Successful renewal at t + 200_000
  const renewed = await renewRebuildLease("vit-ap", "rb-1", lock1.lockEpoch, {
    db,
    leaseMs: 300_000,
    now: () => t + 200_000,
  });
  assert.equal(renewed.leaseExpiresAtMs, t + 500_000);
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directoryRebuild").leaseExpiresAtMs,
    t + 500_000
  );

  // Expired lease rejected
  await assert.rejects(
    () =>
      renewRebuildLease("vit-ap", "rb-1", lock1.lockEpoch, {
        db,
        leaseMs: 300_000,
        now: () => t + 500_001,
      }),
    RebuildLockLostError
  );

  // New owner takes over after expiry
  const lock2 = await acquireRebuildLock("vit-ap", {
    db,
    rebuildId: "rb-2",
    leaseMs: 300_000,
    now: () => t + 500_001,
  });

  // Stale owner (wrong rebuildId or wrong lockEpoch) cannot renew rb-2's lease
  await assert.rejects(
    () =>
      renewRebuildLease("vit-ap", "rb-1", lock1.lockEpoch, {
        db,
        leaseMs: 300_000,
        now: () => t + 500_010,
      }),
    RebuildLockLostError
  );
  await assert.rejects(
    () =>
      renewRebuildLease("vit-ap", "rb-2", lock1.lockEpoch, {
        db,
        leaseMs: 300_000,
        now: () => t + 500_010,
      }),
    RebuildLockLostError
  );
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directoryRebuild").rebuildId,
    "rb-2"
  );
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directoryRebuild").lockEpoch,
    lock2.lockEpoch
  );
});

test("lease heartbeat - renews during long-running scan only when approaching expiry", async () => {
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.0, reviewCount: 1 },
  });

  // Wrap collection("campuses").doc("vit-ap").collection("faculties").get() to simulate slow scan
  let currentNow = 1_000_000;
  const origCollection = db.collection.bind(db);
  db.collection = (name) => {
    const col = origCollection(name);
    if (name !== "campuses") return col;
    return {
      ...col,
      doc: (slug) => {
        const docRef = col.doc(slug);
        const origSub = docRef.collection.bind(docRef);
        return {
          ...docRef,
          collection: (sub) => {
            const subCol = origSub(sub);
            if (sub !== "faculties") return subCol;
            return {
              ...subCol,
              get: async () => {
                // Advance simulated clock past renewal threshold (remaining = 30ms <= 40ms)
                currentNow += 70;
                await new Promise((r) => setTimeout(r, 40));
                return subCol.get();
              },
            };
          },
        };
      },
    };
  };

  const res = await rebuildCampusDirectory("vit-ap", {
    db,
    rebuildId: "rb-heartbeat",
    leaseMs: 100,
    renewWhenRemainingMs: 40,
    heartbeatIntervalMs: 15,
    now: () => currentNow,
  });

  assert.equal(res.rebuildId, "rb-heartbeat");
  // Lock version incremented: 1 (acquire) + >=1 (heartbeat renewal) + 1 (publish) + 1 (release) >= 4
  assert.ok(db.versions.get("campuses/vit-ap/meta/directoryRebuild") >= 4);
  assert.equal(db.store.get("campuses/vit-ap/meta/directoryRebuild").active, false);
});

test("lease expiry & takeover during operation - original process aborts without publishing or releasing new lock", async () => {
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.0, reviewCount: 1 },
  });

  let currentNow = 1_000_000;
  const origCollection = db.collection.bind(db);
  db.collection = (name) => {
    const col = origCollection(name);
    if (name !== "campuses") return col;
    return {
      ...col,
      doc: (slug) => {
        const docRef = col.doc(slug);
        const origSub = docRef.collection.bind(docRef);
        return {
          ...docRef,
          collection: (sub) => {
            const subCol = origSub(sub);
            if (sub !== "faculties") return subCol;
            return {
              ...subCol,
              get: async () => {
                // Simulate lease expiring AND another rebuild taking over during slow scan
                currentNow += 500_000;
                await acquireRebuildLock("vit-ap", {
                  db,
                  rebuildId: "rb-new-owner",
                  leaseMs: 300_000,
                  now: () => currentNow,
                });
                // New owner also publishes its own manifest
                const newPayload = buildDirectoryPayload(
                  "vit-ap",
                  { f1: { id: "f1", name: "New Owner Data", avgRating: 5.0, reviewCount: 9 } },
                  "rb-new-owner",
                  currentNow
                );
                await publishDirectoryManifest("vit-ap", "rb-new-owner", newPayload, { db });
                return subCol.get();
              },
            };
          },
        };
      },
    };
  };

  await assert.rejects(
    () =>
      rebuildCampusDirectory("vit-ap", {
        db,
        rebuildId: "rb-original",
        leaseMs: 300_000,
        renewWhenRemainingMs: 120_000,
        heartbeatIntervalMs: 10_000, // relies on post-scan maybeRenew/assertHealthy
        now: () => currentNow,
      }),
    RebuildLockLostError
  );

  // New owner's manifest and active lock must be completely intact
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directory").generation,
    "rb-new-owner"
  );
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directoryRebuild").rebuildId,
    "rb-new-owner"
  );
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directoryRebuild").active,
    true
  );
});

test("Step 5A - --verify performs no writes, detects discrepancies, and --repair fixes in bounded batches while --dry-run never writes", async () => {
  const docs = {
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.8, reviewCount: 5 },
    "campuses/vit-ap/faculties/f2": { name: "Prof B", avgRating: 4.1, reviewCount: 2 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "gen-1",
      chunked: false,
      faculties: {
        f1: { id: "f1", name: "Prof A", avgRating: 3.0, reviewCount: 1 },
        f_deleted: { id: "f_deleted", name: "Deleted Prof", avgRating: 2.0, reviewCount: 1 },
      },
    },
    "campuses/vit-ap/meta/directoryDirty/pending/f1": {
      facultyId: "f1",
      failedAtMs: 1000,
      reason: "SYNC_TIMEOUT",
    },
  };
  const db = createInMemoryDb(docs);
  const beforeVersion = db.versions.get("campuses/vit-ap/meta/directory");

  // --verify is strictly read-only
  const verifyRes = await verifyCampusDirectory("vit-ap", { db, batchSize: 1 });
  assert.equal(verifyRes.ok, false);
  assert.equal(verifyRes.scanned, 2);
  assert.deepEqual(verifyRes.discrepancies.mismatched, ["f1"]);
  assert.deepEqual(verifyRes.discrepancies.missingInDirectory, ["f2"]);
  assert.deepEqual(verifyRes.discrepancies.extraInDirectory, ["f_deleted"]);
  assert.equal(verifyRes.dirtyRemaining, 1);
  assert.equal(db.versions.get("campuses/vit-ap/meta/directory"), beforeVersion);

  // --repair with dryRun: true performs zero writes
  const dryRepair = await repairCampusDirectory("vit-ap", { db, dryRun: true, batchSize: 1 });
  assert.equal(dryRepair.dryRun, true);
  assert.equal(dryRepair.repaired, 0);
  assert.equal(db.versions.get("campuses/vit-ap/meta/directory"), beforeVersion);

  // --repair writes bounded batches, removes deleted faculty without recreating, and clears dirty marker
  const repairRes = await repairCampusDirectory("vit-ap", { db, dryRun: false, batchSize: 1 });
  assert.equal(repairRes.failed, 0);
  assert.equal(repairRes.remaining, 0);

  const dirFaculties = db.store.get("campuses/vit-ap/meta/directory").faculties;
  assert.equal(dirFaculties.f1.avgRating, 4.8);
  assert.equal(dirFaculties.f2.avgRating, 4.1);
  assert.equal("f_deleted" in dirFaculties, false);
  assert.equal(db.store.has("campuses/vit-ap/meta/directoryDirty/pending/f1"), false);
});

test("Step 5A - reconcileCampusDirectory preserves active rebuild pending markers and reconciles abandoned rebuild markers", async () => {
  // Active non-expired rebuild -> markers preserved
  const activeDb = createInMemoryDb({
    "campuses/vit-v/faculties/f1": { name: "Prof V", avgRating: 4.5, reviewCount: 3 },
    "campuses/vit-v/meta/directory": {
      schemaVersion: 1,
      generation: "gen-1",
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof V", avgRating: 4.0, reviewCount: 2 } },
    },
    "campuses/vit-v/meta/directoryRebuild": {
      active: true,
      rebuildId: "rb-active",
      lockEpoch: 2,
      pendingEpoch: 1,
      startedAtMs: 1000,
      leaseExpiresAtMs: 300_000,
      directoryGeneration: "gen-1",
    },
    "campuses/vit-v/meta/directoryRebuild/pending/f1": { facultyId: "f1", markedAtMs: 2000 },
  });

  const activeRes = await reconcileCampusDirectory("vit-v", { db: activeDb, now: () => 50_000 });
  assert.equal(activeRes.rebuildRemaining, 1);
  assert.equal(activeDb.store.get("campuses/vit-v/meta/directoryRebuild").rebuildId, "rb-active");

  // Expired lease -> reconcileCampusDirectory takes over, reconciles pending, and releases lock
  const abandonedRes = await reconcileCampusDirectory("vit-v", {
    db: activeDb,
    now: () => 400_000,
    rebuildId: "rb-recovery",
  });
  assert.equal(abandonedRes.remaining, 0);
  assert.equal(activeDb.store.get("campuses/vit-v/meta/directory").faculties.f1.avgRating, 4.5);
  assert.equal(activeDb.store.get("campuses/vit-v/meta/directoryRebuild").active, false);
});

test("Fix 2 - reconcileCampusDirectory does not steal a fresh lock acquired after pre-tx expired read unless forceTakeover is true", async () => {
  const makeExpiredDb = () => {
    const db = createInMemoryDb({
      "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.6, reviewCount: 3 },
      "campuses/vit-ap/meta/directory": {
        schemaVersion: 1,
        generation: "gen-1",
        chunked: false,
        faculties: { f1: { id: "f1", name: "Prof A", avgRating: 4.0, reviewCount: 2 } },
      },
      "campuses/vit-ap/meta/directoryRebuild": {
        active: true,
        rebuildId: "rb-expired",
        lockEpoch: 1,
        pendingEpoch: 1,
        startedAtMs: 1000,
        leaseExpiresAtMs: 2000, // expired at now=5000
        directoryGeneration: "gen-1",
      },
      "campuses/vit-ap/meta/directoryRebuild/pending/f1": { facultyId: "f1", markedAtMs: 1500 },
    });

    // Deterministically inject a fresh active lock right before acquireRebuildLock's transaction runs
    let injected = false;
    const origRunTx = db.runTransaction.bind(db);
    db.runTransaction = async (fn) => {
      if (!injected) {
        injected = true;
        db.store.set("campuses/vit-ap/meta/directoryRebuild", {
          active: true,
          rebuildId: "fresh-owner",
          lockEpoch: 2,
          pendingEpoch: 1,
          startedAtMs: 4999,
          leaseExpiresAtMs: 304_999,
          directoryGeneration: "gen-1",
        });
        db.versions.set(
          "campuses/vit-ap/meta/directoryRebuild",
          (db.versions.get("campuses/vit-ap/meta/directoryRebuild") || 0) + 1
        );
      }
      return origRunTx(fn);
    };
    return db;
  };

  // Without forceTakeover -> must NOT steal fresh-owner's lock
  const dbSafe = makeExpiredDb();
  const resSafe = await reconcileCampusDirectory("vit-ap", {
    db: dbSafe,
    forceTakeover: false,
    now: () => 5000,
    rebuildId: "rb-reconcile",
  });
  assert.equal(resSafe.failed, 1);
  assert.equal(dbSafe.store.get("campuses/vit-ap/meta/directoryRebuild").rebuildId, "fresh-owner");
  assert.equal(dbSafe.store.get("campuses/vit-ap/meta/directoryRebuild").lockEpoch, 2);

  // With explicit forceTakeover: true -> takeover succeeds and reconciles
  const dbForce = makeExpiredDb();
  const resForce = await reconcileCampusDirectory("vit-ap", {
    db: dbForce,
    forceTakeover: true,
    now: () => 5000,
    rebuildId: "rb-force",
  });
  assert.equal(resForce.failed, 0);
  assert.equal(resForce.remaining, 0);
  assert.equal(dbForce.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating, 4.6);
});

test("Fix 4 - validateSafeDocByteLimit rejects invalid or unsafe document size limits", () => {
  assert.equal(validateSafeDocByteLimit(SAFE_DOC_BYTE_LIMIT), SAFE_DOC_BYTE_LIMIT);
  assert.equal(validateSafeDocByteLimit(1024), 1024);
  for (const bad of [0, -1, 100, 255, SAFE_DOC_BYTE_LIMIT + 1, 1000.5, "1024", null]) {
    assert.throws(() => validateSafeDocByteLimit(bad), /Invalid safeDocByteLimit/);
    assert.throws(
      () => buildDirectoryPayload("vit-ap", {}, "g1", 1000, { safeDocByteLimit: bad }),
      /Invalid safeDocByteLimit/
    );
  }
});

test("count threshold - <= MAX_FACULTIES_PER_DOC and <= 700 KB remains unchunked", () => {
  const exactLimitMap = {};
  for (let i = 0; i < MAX_FACULTIES_PER_DOC; i += 1) {
    const id = `fac_${String(i).padStart(4, "0")}`;
    exactLimitMap[id] = {
      id,
      name: `Prof. Test ${i}`,
      department: "CSE",
      avgRating: 4.1,
      reviewCount: 2,
    };
  }

  const payload = buildDirectoryPayload("vit-ap", exactLimitMap, "gen-exact", 1000);
  assert.equal(payload.chunked, false);
  assert.equal(payload.chunks.length, 0);
  assert.equal(payload.manifest.chunked, false);
  assert.equal(payload.manifest.chunkCount, 0);
  assert.equal(payload.manifest.totalFaculties, MAX_FACULTIES_PER_DOC);
  assert.ok(payload.totalByteSize <= SAFE_DOC_BYTE_LIMIT);
  assert.equal(Object.keys(payload.manifest.faculties).length, MAX_FACULTIES_PER_DOC);
});

test("count threshold - 1,713 realistic Chennai-sized records (< 700 KB) chunk cleanly with <= 800 per chunk and zero loss", () => {
  const chennaiMap = {};
  for (let i = 0; i < 1713; i += 1) {
    const id = `vitc_fac_${String(i).padStart(4, "0")}`;
    chennaiMap[id] = {
      id,
      name: `Dr. Chennai Faculty ${i}`,
      designation: "Associate Professor",
      department: "School of Computer Science",
      photo: `https://example.com/photos/${id}.jpg`,
      avgRating: 4.2,
      avgAttendance: 4.4,
      avgCorrection: 4.0,
      avgTeaching: 4.3,
      avgApproachability: 4.1,
      reviewCount: i % 15,
    };
  }

  const payload = buildDirectoryPayload("vit-c", chennaiMap, "gen-chennai", 2000);
  assert.ok(
    payload.totalByteSize <= SAFE_DOC_BYTE_LIMIT,
    `Expected ~444 KB (< ${SAFE_DOC_BYTE_LIMIT}), got ${payload.totalByteSize}`
  );
  assert.equal(payload.chunked, true);
  assert.equal(payload.manifest.chunked, true);
  assert.equal(payload.manifest.totalFaculties, 1713);
  assert.equal(payload.manifest.faculties, undefined);
  assert.ok(payload.chunks.length >= 3);
  assert.equal(payload.manifest.chunkCount, payload.chunks.length);

  const seenIds = new Set();
  let totalCount = 0;
  for (const chunk of payload.chunks) {
    const ids = Object.keys(chunk.faculties);
    assert.ok(ids.length > 0);
    assert.ok(
      ids.length <= MAX_FACULTIES_PER_DOC,
      `Chunk has ${ids.length} faculties (> ${MAX_FACULTIES_PER_DOC})`
    );
    assert.ok(chunk.byteSize <= SAFE_DOC_BYTE_LIMIT);
    for (const id of ids) {
      assert.equal(seenIds.has(id), false, `Duplicate faculty id ${id}`);
      seenIds.add(id);
      assert.deepEqual(chunk.faculties[id], chennaiMap[id]);
      totalCount += 1;
    }
  }
  assert.equal(totalCount, 1713);
  assert.equal(seenIds.size, 1713);
});

test("byte threshold - <= MAX_FACULTIES_PER_DOC still chunks when serialized payload exceeds 700 KB", () => {
  const heavySmallCountMap = {};
  const pad = "x".repeat(2000);
  for (let i = 0; i < 420; i += 1) {
    const id = `heavy_${String(i).padStart(3, "0")}`;
    heavySmallCountMap[id] = {
      id,
      name: `${id}_${pad}`,
      department: "ECE",
      avgRating: 4.0,
      reviewCount: 1,
    };
  }
  assert.ok(Object.keys(heavySmallCountMap).length <= MAX_FACULTIES_PER_DOC);

  const payload = buildDirectoryPayload("vit-v", heavySmallCountMap, "gen-bytes", 3000);
  assert.ok(payload.totalByteSize > SAFE_DOC_BYTE_LIMIT);
  assert.equal(payload.chunked, true);
  assert.ok(payload.chunks.length >= 2);

  const seenIds = new Set();
  for (const chunk of payload.chunks) {
    assert.ok(chunk.byteSize <= SAFE_DOC_BYTE_LIMIT);
    for (const id of Object.keys(chunk.faculties)) {
      assert.equal(seenIds.has(id), false);
      seenIds.add(id);
    }
  }
  assert.equal(seenIds.size, 420);
});

test("count threshold - sorted_ranges fallback and validateMaxFacultiesPerDoc enforce per-chunk count", () => {
  for (const bad of [0, -1, MAX_FACULTIES_PER_DOC + 1, 10.5, "800", null]) {
    assert.throws(() => validateMaxFacultiesPerDoc(bad), /Invalid maxFacultiesPerDoc/);
  }

  // 40 records with maxFacultiesPerDoc=2 forces sorted_ranges fallback (since > MAX_CHUNKS * 2)
  const map = {};
  for (let i = 0; i < 40; i += 1) {
    const id = `r_${String(i).padStart(2, "0")}`;
    map[id] = { id, name: `Fac ${i}` };
  }

  const payload = buildDirectoryPayload("vit-c", map, "gen-range", 4000, {
    maxFacultiesPerDoc: 2,
  });
  assert.equal(payload.chunked, true);
  assert.equal(payload.manifest.chunkStrategy, "sorted_ranges");
  assert.equal(payload.chunks.length, 20);
  for (const chunk of payload.chunks) {
    assert.ok(Object.keys(chunk.faculties).length <= 2);
  }
});
