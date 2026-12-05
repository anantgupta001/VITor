/**
 * Step 4 Tests: Post-Commit Faculty Directory Synchronization.
 * Covers route scheduling (POST/DELETE/moderate/restore), idempotent sync,
 * durable dirty markers, pendingEpoch + rebuild concurrency, and stale metaCache refresh.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { POST as reviewPost, DELETE as reviewDelete } from "../app/api/reviews/route.js";
import { POST as moderatePost } from "../app/api/reviews/moderate/route.js";
import { POST as restorePost } from "../app/api/reviews/restore/route.js";
import { adminAuth, adminDb, adminAppCheck } from "../lib/firebase/admin.js";
import { ReviewsTransactionCoordinator } from "../lib/server/reviews-transaction.js";
import {
  syncFacultyDirectoryEntry,
  syncFacultyDirectoryEntrySafe,
  recordDirectoryDirtyMarker,
  reconcileDirtyBatch,
  reconcileDirtyMarkers,
  clearDirectoryMetaCache,
  setDirectorySyncScheduler,
  scheduleDirectorySync,
} from "../lib/server/faculty-directory.js";
import {
  acquireRebuildLock,
  publishDirectoryManifest,
  reconcilePendingBatch,
  releaseRebuildLock,
  buildDirectoryPayload,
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
            if (!rest.includes("/")) entries.push([rest, k, v]);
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
              return target.get();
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
              const segments = fieldOrObj.segments || String(fieldOrObj).split(".");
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

        let conflict = false;
        for (const [p, v] of readVersions.entries()) {
          if ((versions.get(p) || 0) !== v) {
            conflict = true;
            break;
          }
        }
        if (conflict) continue;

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
      const err = new Error("ABORTED: Too much contention");
      err.code = "ABORTED";
      throw err;
    },
  };
}

function makeMockRequest({ method = "POST", headers = {}, body = null, url = "http://localhost:3000/api/reviews" } = {}) {
  const headerMap = new Map();
  for (const [k, v] of Object.entries(headers)) headerMap.set(k.toLowerCase(), v);
  return {
    method,
    url,
    headers: { get: (h) => headerMap.get(h.toLowerCase()) || null },
    json: async () => body || {},
  };
}

function mockAuthAndFaculty(t, { isAdmin = false } = {}) {
  t.mock.method(adminAuth, "verifyIdToken", async () => ({
    uid: "u-1",
    email: "student@vitapstudent.ac.in",
    email_verified: true,
    ...(isAdmin ? { admin: true } : {}),
  }));
  t.mock.method(adminAppCheck, "verifyToken", async () => ({ appId: "test" }));
  t.mock.method(adminDb, "collection", () => ({
    doc: () => ({
      collection: () => ({
        doc: () => ({
          get: async () => ({ exists: true, id: "fac-1", data: () => ({ name: "Prof" }) }),
        }),
      }),
    }),
  }));
}

test("routes - successful POST, DELETE, moderate, restore schedule directory sync; failed mutations do not", async (t) => {
  const scheduled = [];
  setDirectorySyncScheduler((campus, facId) => scheduled.push([campus, facId]));
  t.after(() => setDirectorySyncScheduler(null));

  mockAuthAndFaculty(t, { isAdmin: true });

  t.mock.method(ReviewsTransactionCoordinator, "submitOrUpdateReview", async () => ({
    isNew: true,
    statusCode: 201,
    success: true,
    updatedStats: { avgRating: 4.5, reviewCount: 2 },
  }));
  t.mock.method(ReviewsTransactionCoordinator, "deleteReview", async () => ({
    success: true,
    updatedStats: { avgRating: 4.0, reviewCount: 1 },
  }));
  t.mock.method(ReviewsTransactionCoordinator, "moderateReview", async () => ({
    success: true,
    updatedStats: { avgRating: 4.0, reviewCount: 1 },
  }));
  t.mock.method(ReviewsTransactionCoordinator, "restoreReview", async () => ({
    success: true,
    updatedStats: { avgRating: 4.5, reviewCount: 2 },
  }));

  const baseHeaders = {
    authorization: "Bearer tok",
    "x-firebase-appcheck": "app-tok",
  };

  const resPost = await reviewPost(
    makeMockRequest({
      headers: baseHeaders,
      body: {
        campusSlug: "vit-ap",
        facultyId: "fac-1",
        ratings: { attendance: 5, correction: 4, teaching: 5, approachability: 4 },
        comment: "Very clear explanations and fair grading.",
      },
    })
  );
  assert.equal(resPost.status, 201);

  const resDel = await reviewDelete(
    makeMockRequest({ method: "DELETE", headers: baseHeaders, body: { campusSlug: "vit-ap", facultyId: "fac-1" } })
  );
  assert.equal(resDel.status, 200);

  const resMod = await moderatePost(
    makeMockRequest({
      headers: baseHeaders,
      body: { campusSlug: "vit-ap", facultyId: "fac-1", targetUserId: "u-2", action: "HIDE", reason: "spam" },
    })
  );
  assert.equal(resMod.status, 200);

  const resRes = await restorePost(
    makeMockRequest({ headers: baseHeaders, body: { campusSlug: "vit-ap", facultyId: "fac-1" } })
  );
  assert.equal(resRes.status, 200);

  assert.deepEqual(scheduled, [
    ["vit-ap", "fac-1"],
    ["vit-ap", "fac-1"],
    ["vit-ap", "fac-1"],
    ["vit-ap", "fac-1"],
  ]);

  // Failed mutation must NOT schedule sync
  scheduled.length = 0;
  t.mock.method(console, "error", () => {});
  t.mock.method(ReviewsTransactionCoordinator, "submitOrUpdateReview", async () => {
    throw new Error("boom");
  });

  const resFail = await reviewPost(
    makeMockRequest({
      headers: baseHeaders,
      body: {
        campusSlug: "vit-ap",
        facultyId: "fac-1",
        ratings: { attendance: 5, correction: 4, teaching: 5, approachability: 4 },
        comment: "Very clear explanations and fair grading.",
      },
    })
  );
  assert.equal(resFail.status, 500);
  assert.equal(scheduled.length, 0);
});

test("syncFacultyDirectoryEntry - updates entry idempotently from authoritative faculty doc (including dotted IDs)", async () => {
  clearDirectoryMetaCache();
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f.dot": {
      name: "Dr. Dot",
      department: "CSE",
      avgRating: 4.75,
      reviewCount: 10,
      secretField: "must-not-leak",
    },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "gen-1",
      chunked: false,
      faculties: {
        "f.dot": { id: "f.dot", name: "Dr. Dot", avgRating: 4.0, reviewCount: 9 },
      },
    },
    "campuses/vit-ap/meta/directoryRebuild": {
      active: false,
      directoryGeneration: "gen-1",
      pendingEpoch: 0,
    },
  });

  const res1 = await syncFacultyDirectoryEntry("vit-ap", "f.dot", { db });
  const res2 = await syncFacultyDirectoryEntry("vit-ap", "f.dot", { db });
  assert.equal(res1.synced, true);
  assert.equal(res2.synced, true);

  const entry = db.store.get("campuses/vit-ap/meta/directory").faculties["f.dot"];
  assert.equal(entry.avgRating, 4.75);
  assert.equal(entry.reviewCount, 10);
  assert.equal("secretField" in entry, false);
});

test("syncFacultyDirectoryEntrySafe - writes durable dirty marker on failure and never throws", async (t) => {
  t.mock.method(console, "error", () => {});
  clearDirectoryMetaCache();

  // Case 1: missing manifest -> DirectoryNotReadyError -> writes directoryDirty/pending/{facultyId}
  const db = createInMemoryDb({});
  const out = await syncFacultyDirectoryEntrySafe("vit-v", "fac-42", {
    db,
    maxRetries: 0,
    now: () => 123456,
  });

  assert.equal(out.ok, false);
  const dirty = db.store.get("campuses/vit-v/meta/directoryDirty/pending/fac-42");
  assert.equal(dirty.facultyId, "fac-42");
  assert.equal(dirty.failedAtMs, 123456);
  assert.equal(dirty.reason, "DIRECTORY_NOT_READY");
  assert.equal(typeof dirty.failureId, "string");
  assert.ok(dirty.failureId.length > 0);
});

test("concurrent rebuild + sync - pendingEpoch increments atomically and prevents lost update on lock release", async () => {
  clearDirectoryMetaCache();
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

  // Concurrent mutation happens while rebuild lock is active, right before releaseRebuildLock commits
  db.setOnBeforeTxCommit(async () => {
    db.store.set("campuses/vit-ap/faculties/f1", { name: "Prof A", avgRating: 4.9, reviewCount: 6 });
    await syncFacultyDirectoryEntry("vit-ap", "f1", { db, now: () => 2000 });
  });

  const rel1 = await releaseRebuildLock("vit-ap", "rb-1", { db });
  assert.equal(rel1.released, false);
  assert.equal(db.store.get("campuses/vit-ap/meta/directoryRebuild").pendingEpoch, 1);
  assert.equal(
    db.store.has("campuses/vit-ap/meta/directoryRebuild/pending/f1"),
    true
  );

  // Reconcile pending marker and release
  const rec = await reconcilePendingBatch("vit-ap", "rb-1", { db });
  assert.equal(rec.reconciled, 1);
  assert.equal(db.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating, 4.9);

  const rel2 = await releaseRebuildLock("vit-ap", "rb-1", { db });
  assert.equal(rel2.released, true);
});

test("stale metaCache refreshes automatically when directoryGeneration changes across instances", async () => {
  clearDirectoryMetaCache();
  const db = createInMemoryDb({
    "campuses/vit-c/faculties/f1": { name: "Prof C", avgRating: 4.2, reviewCount: 3 },
    "campuses/vit-c/meta/directory": {
      schemaVersion: 1,
      generation: "gen-old",
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof C", avgRating: 3.0, reviewCount: 1 } },
    },
    "campuses/vit-c/meta/directoryRebuild": {
      active: false,
      directoryGeneration: "gen-old",
      pendingEpoch: 0,
    },
  });

  // Warm metaCache on gen-old
  await syncFacultyDirectoryEntry("vit-c", "f1", { db });

  // Another instance publishes gen-new as chunked
  db.store.set("campuses/vit-c/meta/directory", {
    schemaVersion: 1,
    generation: "gen-new",
    chunked: true,
    chunkStrategy: "sha256_mod",
    chunkCount: 1,
    faculties: undefined,
  });
  db.store.set("campuses/vit-c/meta/directory/generations/gen-new/chunks/0", {
    faculties: { f1: { id: "f1", name: "Prof C", avgRating: 4.2, reviewCount: 3 } },
  });
  db.store.set("campuses/vit-c/meta/directoryRebuild", {
    active: false,
    directoryGeneration: "gen-new",
    pendingEpoch: 0,
  });

  // Update faculty doc and sync using stale metaCache -> auto-refreshes and writes to chunk 0!
  db.store.set("campuses/vit-c/faculties/f1", { name: "Prof C", avgRating: 4.8, reviewCount: 4 });
  const res = await syncFacultyDirectoryEntry("vit-c", "f1", { db });
  assert.equal(res.synced, true);
  assert.equal(
    db.store.get("campuses/vit-c/meta/directory/generations/gen-new/chunks/0").faculties.f1.avgRating,
    4.8
  );
});

test("idempotency replay schedules sync while noOp skips sync", async (t) => {
  const scheduled = [];
  setDirectorySyncScheduler((campus, facId) => scheduled.push([campus, facId]));
  t.after(() => setDirectorySyncScheduler(null));

  mockAuthAndFaculty(t, { isAdmin: true });
  const baseHeaders = { authorization: "Bearer tok", "x-firebase-appcheck": "app-tok" };

  t.mock.method(ReviewsTransactionCoordinator, "submitOrUpdateReview", async () => ({
    isReplay: true,
    statusCode: 201,
    success: true,
  }));
  t.mock.method(ReviewsTransactionCoordinator, "deleteReview", async () => ({
    isReplay: true,
    success: true,
  }));
  t.mock.method(ReviewsTransactionCoordinator, "moderateReview", async () => ({
    isReplay: true,
    success: true,
  }));
  t.mock.method(ReviewsTransactionCoordinator, "restoreReview", async () => ({
    isReplay: true,
    success: true,
  }));

  await reviewPost(
    makeMockRequest({
      headers: baseHeaders,
      body: {
        campusSlug: "vit-ap",
        facultyId: "fac-1",
        ratings: { attendance: 5, correction: 4, teaching: 5, approachability: 4 },
        comment: "Very clear explanations and fair grading.",
      },
    })
  );
  await reviewDelete(
    makeMockRequest({ method: "DELETE", headers: baseHeaders, body: { campusSlug: "vit-ap", facultyId: "fac-1" } })
  );
  await moderatePost(
    makeMockRequest({
      headers: baseHeaders,
      body: { campusSlug: "vit-ap", facultyId: "fac-1", targetUserId: "u-2", action: "HIDE", reason: "spam" },
    })
  );
  await restorePost(
    makeMockRequest({ headers: baseHeaders, body: { campusSlug: "vit-ap", facultyId: "fac-1" } })
  );

  assert.equal(scheduled.length, 4);

  // noOp: true must still skip sync
  scheduled.length = 0;
  t.mock.method(ReviewsTransactionCoordinator, "submitOrUpdateReview", async () => ({
    noOp: true,
    statusCode: 200,
    success: true,
  }));
  const resNoOp = await reviewPost(
    makeMockRequest({
      headers: baseHeaders,
      body: {
        campusSlug: "vit-ap",
        facultyId: "fac-1",
        ratings: { attendance: 5, correction: 4, teaching: 5, approachability: 4 },
        comment: "Very clear explanations and fair grading.",
      },
    })
  );
  assert.equal(resNoOp.status, 200);
  assert.equal(scheduled.length, 0);
});

test("scheduling failure isolation - logs, writes dirty marker, and preserves committed response even if dirty marker fails", async (t) => {
  const errorsLogged = [];
  t.mock.method(console, "error", (...args) => errorsLogged.push(args.join(" ")));
  setDirectorySyncScheduler(() => {
    const err = new Error("after() outside request scope");
    err.code = "AFTER_FAILED";
    throw err;
  });
  t.after(() => setDirectorySyncScheduler(null));

  const db = createInMemoryDb({});
  await scheduleDirectorySync("vit-ap", "fac-9", { db, now: () => 9999 });
  const schedDirty = db.store.get("campuses/vit-ap/meta/directoryDirty/pending/fac-9");
  assert.equal(schedDirty.facultyId, "fac-9");
  assert.equal(schedDirty.failedAtMs, 9999);
  assert.equal(schedDirty.reason, "AFTER_FAILED");
  assert.equal(typeof schedDirty.failureId, "string");
  assert.ok(schedDirty.failureId.length > 0);
  assert.ok(errorsLogged.some((m) => m.includes("Failed to schedule directory sync")));

  // Also verify route returns 201 even if scheduling + dirty-marker write both fail
  mockAuthAndFaculty(t);
  t.mock.method(ReviewsTransactionCoordinator, "submitOrUpdateReview", async () => ({
    isNew: true,
    statusCode: 201,
    success: true,
  }));
  const res = await reviewPost(
    makeMockRequest({
      headers: { authorization: "Bearer tok", "x-firebase-appcheck": "app-tok" },
      body: {
        campusSlug: "vit-ap",
        facultyId: "fac-1",
        ratings: { attendance: 5, correction: 4, teaching: 5, approachability: 4 },
        comment: "Very clear explanations and fair grading.",
      },
    })
  );
  assert.equal(res.status, 201);
  assert.ok(errorsLogged.some((m) => m.includes("Failed to write directoryDirty marker")));
});

test("missing expectedGeneration refreshes metaCache and prevents chunked vs single-doc confusion", async () => {
  clearDirectoryMetaCache();
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.9, reviewCount: 5 },
    // Initial manifest has no generation field (expectedGeneration === null)
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof A", avgRating: 4.0, reviewCount: 4 } },
    },
    "campuses/vit-ap/meta/directoryRebuild": {
      active: false,
      directoryGeneration: null,
      pendingEpoch: 0,
    },
  });

  // Warm metaCache with expectedGeneration = null
  await syncFacultyDirectoryEntry("vit-ap", "f1", { db });

  // Another instance publishes a chunked directory with generation "gen-2"
  db.store.set("campuses/vit-ap/meta/directory", {
    schemaVersion: 1,
    generation: "gen-2",
    chunked: true,
    chunkStrategy: "sha256_mod",
    chunkCount: 1,
  });
  db.store.set("campuses/vit-ap/meta/directory/generations/gen-2/chunks/0", {
    faculties: { f1: { id: "f1", name: "Prof A", avgRating: 4.0, reviewCount: 4 } },
  });
  db.store.set("campuses/vit-ap/meta/directoryRebuild", {
    active: false,
    directoryGeneration: "gen-2",
    pendingEpoch: 0,
  });

  db.store.set("campuses/vit-ap/faculties/f1", { name: "Prof A", avgRating: 5.0, reviewCount: 6 });
  const res = await syncFacultyDirectoryEntry("vit-ap", "f1", { db });
  assert.equal(res.synced, true);
  assert.equal(
    db.store.get("campuses/vit-ap/meta/directory/generations/gen-2/chunks/0").faculties.f1.avgRating,
    5.0
  );
  // Single-doc manifest must NOT have a stray faculties map written onto it
  assert.equal(db.store.get("campuses/vit-ap/meta/directory").faculties, undefined);
});

test("syncFacultyDirectoryEntrySafe - retries transient ABORTED error and records SYNC_TIMEOUT on timeout", async (t) => {
  t.mock.method(console, "error", () => {});
  clearDirectoryMetaCache();

  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.6, reviewCount: 3 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "gen-1",
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof A", avgRating: 4.0, reviewCount: 2 } },
    },
    "campuses/vit-ap/meta/directoryRebuild": {
      active: false,
      directoryGeneration: "gen-1",
      pendingEpoch: 0,
    },
  });

  // 1. Transient ABORTED on first attempt, succeeds on second
  let calls = 0;
  const origRunTx = db.runTransaction.bind(db);
  db.runTransaction = async (fn) => {
    calls += 1;
    if (calls === 1) {
      const err = new Error("ABORTED");
      err.code = "ABORTED";
      throw err;
    }
    return origRunTx(fn);
  };

  const retryRes = await syncFacultyDirectoryEntrySafe("vit-ap", "f1", {
    db,
    baseDelayMs: 5,
    maxRetries: 2,
  });
  assert.equal(retryRes.ok, true);
  assert.equal(calls, 2);
  assert.equal(db.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating, 4.6);

  // 2. Timeout -> records SYNC_TIMEOUT dirty marker
  db.runTransaction = async () => new Promise((r) => setTimeout(r, 150));
  const timeoutRes = await syncFacultyDirectoryEntrySafe("vit-ap", "f1", {
    db,
    timeoutMs: 20,
    maxRetries: 0,
    now: () => 5555,
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.reason, "SYNC_TIMEOUT");
  const timeoutDirty = db.store.get("campuses/vit-ap/meta/directoryDirty/pending/f1");
  assert.equal(timeoutDirty.facultyId, "f1");
  assert.equal(timeoutDirty.failedAtMs, 5555);
  assert.equal(timeoutDirty.reason, "SYNC_TIMEOUT");
  assert.equal(typeof timeoutDirty.failureId, "string");
  assert.ok(timeoutDirty.failureId.length > 0);
});

test("late sync rejection after timeout does not emit unhandledRejection", async (t) => {
  t.mock.method(console, "error", () => {});
  clearDirectoryMetaCache();

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const db = createInMemoryDb({
    "campuses/vit-ap/meta/directory": { schemaVersion: 1, generation: "g1", chunked: false, faculties: {} },
  });
  db.runTransaction = async () => {
    await new Promise((r) => setTimeout(r, 50));
    throw new Error("LATE_FIRESTORE_FAILURE");
  };

  const res = await syncFacultyDirectoryEntrySafe("vit-ap", "f1", {
    db,
    timeoutMs: 10,
    maxRetries: 0,
    now: () => 7777,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "SYNC_TIMEOUT");

  // Wait for the late rejection to settle
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(unhandled.length, 0);
});

test("reconcileDirtyMarkers - reconciles single-doc, chunked, deleted faculty, idempotency, and bounded pagination", async (t) => {
  t.mock.method(console, "warn", () => {});

  // 1. Single-doc with 5 dirty markers, 1 deleted faculty in directory, 1 deleted faculty absent from directory
  const docs = {
    "campuses/vit-ap/faculties/f1": { name: "Prof 1", avgRating: 4.5, reviewCount: 2 },
    "campuses/vit-ap/faculties/f2": { name: "Prof 2", avgRating: 3.8, reviewCount: 4 },
    "campuses/vit-ap/faculties/f3": { name: "Prof 3", avgRating: 4.9, reviewCount: 9 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "g1",
      chunked: false,
      faculties: {
        f1: { id: "f1", name: "Prof 1", avgRating: 3.0, reviewCount: 1 },
        f_del_in_dir: { id: "f_del_in_dir", name: "Gone", avgRating: 2.0, reviewCount: 1 },
      },
    },
    "campuses/vit-ap/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
    "campuses/vit-ap/meta/directoryDirty/pending/f2": { facultyId: "f2", failedAtMs: 101 },
    "campuses/vit-ap/meta/directoryDirty/pending/f3": { facultyId: "f3", failedAtMs: 102 },
    "campuses/vit-ap/meta/directoryDirty/pending/f_del_in_dir": { facultyId: "f_del_in_dir", failedAtMs: 103 },
    "campuses/vit-ap/meta/directoryDirty/pending/f_del_absent": { facultyId: "f_del_absent", failedAtMs: 104 },
  };
  const db = createInMemoryDb(docs);

  const res = await reconcileDirtyMarkers("vit-ap", { db, batchSize: 2 });
  assert.equal(res.scanned, 5);
  assert.equal(res.repaired, 4); // f1, f2, f3 updated + f_del_in_dir removed
  assert.equal(res.skipped, 1); // f_del_absent cleared without recreation
  assert.equal(res.failed, 0);
  assert.equal(res.remaining, 0);

  const dir = db.store.get("campuses/vit-ap/meta/directory").faculties;
  assert.equal(dir.f1.avgRating, 4.5);
  assert.equal(dir.f2.avgRating, 3.8);
  assert.equal(dir.f3.avgRating, 4.9);
  assert.equal("f_del_in_dir" in dir, false);
  assert.equal("f_del_absent" in dir, false);

  // Repeated reconciliation is idempotent (0 scanned, 0 remaining)
  const repeat = await reconcileDirtyMarkers("vit-ap", { db, batchSize: 2 });
  assert.equal(repeat.scanned, 0);
  assert.equal(repeat.repaired, 0);
  assert.equal(repeat.remaining, 0);

  // 2. Chunked directory reconciliation
  const chunkDb = createInMemoryDb({
    "campuses/vit-c/faculties/f1": { name: "Prof C", avgRating: 4.7, reviewCount: 5 },
    "campuses/vit-c/meta/directory": {
      schemaVersion: 1,
      generation: "gen-c",
      chunked: true,
      chunkStrategy: "sha256_mod",
      chunkCount: 1,
    },
    "campuses/vit-c/meta/directory/generations/gen-c/chunks/0": {
      faculties: { f1: { id: "f1", name: "Prof C", avgRating: 3.1, reviewCount: 1 } },
    },
    "campuses/vit-c/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
  });
  const chunkRes = await reconcileDirtyMarkers("vit-c", { db: chunkDb });
  assert.equal(chunkRes.repaired, 1);
  assert.equal(chunkRes.remaining, 0);
  assert.equal(
    chunkDb.store.get("campuses/vit-c/meta/directory/generations/gen-c/chunks/0").faculties.f1.avgRating,
    4.7
  );
});

test("reconcileDirtyMarkers - handles changed marker, transient retry, missing manifest, and missing chunk", async (t) => {
  t.mock.method(console, "error", () => {});

  // 1. Marker changed between candidate selection and transactional read -> not blindly deleted
  const dbChanged = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.4, reviewCount: 3 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "g1",
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof A", avgRating: 3.0, reviewCount: 1 } },
    },
    "campuses/vit-ap/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
  });
  const origDoc = dbChanged.collection("campuses").doc("vit-ap").collection("meta").doc("directoryDirty").collection("pending");
  // Hook tx.get inside runTransaction to bump failedAtMs once right before tx reads it
  let bumped = false;
  const origRunTx = dbChanged.runTransaction.bind(dbChanged);
  dbChanged.runTransaction = async (fn) => {
    if (!bumped) {
      bumped = true;
      dbChanged.store.set("campuses/vit-ap/meta/directoryDirty/pending/f1", {
        facultyId: "f1",
        failedAtMs: 999,
      });
    }
    return origRunTx(fn);
  };
  const pass1 = await reconcileDirtyBatch("vit-ap", { db: dbChanged });
  assert.equal(pass1.skipped, 1);
  assert.equal(dbChanged.store.has("campuses/vit-ap/meta/directoryDirty/pending/f1"), true);
  // Next pass sees consistent failedAtMs = 999, repairs, and clears marker
  const pass2 = await reconcileDirtyBatch("vit-ap", { db: dbChanged });
  assert.equal(pass2.repaired, 1);
  assert.equal(dbChanged.store.has("campuses/vit-ap/meta/directoryDirty/pending/f1"), false);
  assert.equal(dbChanged.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating, 4.4);

  // 2. Transient ABORTED error during reconciliation retries and succeeds
  const dbRetry = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.9, reviewCount: 4 },
    "campuses/vit-ap/meta/directory": { schemaVersion: 1, generation: "g1", chunked: false, faculties: {} },
    "campuses/vit-ap/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
  });
  let txCalls = 0;
  const origRetryTx = dbRetry.runTransaction.bind(dbRetry);
  dbRetry.runTransaction = async (fn) => {
    txCalls += 1;
    if (txCalls === 1) {
      const err = new Error("ABORTED");
      err.code = "ABORTED";
      throw err;
    }
    return origRetryTx(fn);
  };
  const retryRes = await reconcileDirtyMarkers("vit-ap", { db: dbRetry, baseDelayMs: 5 });
  assert.equal(retryRes.repaired, 1);
  assert.equal(txCalls, 2);

  // 3. Missing manifest -> fails batch cleanly and preserves dirty marker
  const dbNoManifest = createInMemoryDb({
    "campuses/vit-ap/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
  });
  const resNoManifest = await reconcileDirtyMarkers("vit-ap", { db: dbNoManifest, maxRetries: 0 });
  assert.equal(resNoManifest.failed, 1);
  assert.equal(resNoManifest.remaining, 1);

  // 4. Missing target chunk -> fails batch cleanly and preserves dirty marker
  const dbNoChunk = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.0, reviewCount: 1 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "g1",
      chunked: true,
      chunkStrategy: "sha256_mod",
      chunkCount: 2,
    },
    "campuses/vit-ap/meta/directoryDirty/pending/f1": { facultyId: "f1", failedAtMs: 100 },
  });
  const resNoChunk = await reconcileDirtyMarkers("vit-ap", { db: dbNoChunk, maxRetries: 0 });
  assert.equal(resNoChunk.failed, 1);
  assert.equal(resNoChunk.remaining, 1);
});

test("Fix 3 - same failedAtMs with different failureId values are treated as distinct updates", async () => {
  const db = createInMemoryDb({
    "campuses/vit-ap/faculties/f1": { name: "Prof A", avgRating: 4.9, reviewCount: 5 },
    "campuses/vit-ap/meta/directory": {
      schemaVersion: 1,
      generation: "g1",
      chunked: false,
      faculties: { f1: { id: "f1", name: "Prof A", avgRating: 3.0, reviewCount: 1 } },
    },
  });

  // Record first failure at fixed timestamp 1000
  await recordDirectoryDirtyMarker("vit-ap", "f1", "SYNC_TIMEOUT", { db, now: () => 1000 });
  const marker1 = db.store.get("campuses/vit-ap/meta/directoryDirty/pending/f1");
  assert.equal(typeof marker1.failureId, "string");
  assert.equal(marker1.failedAtMs, 1000);

  // Simulate another failure arriving in the EXACT SAME millisecond (1000) after candidate selection
  let bumpedSameMs = false;
  const origRunTx = db.runTransaction.bind(db);
  db.runTransaction = async (fn) => {
    if (!bumpedSameMs) {
      bumpedSameMs = true;
      await recordDirectoryDirtyMarker("vit-ap", "f1", "ABORTED", { db, now: () => 1000 });
    }
    return origRunTx(fn);
  };

  const marker2 = await (async () => {
    const pass1 = await reconcileDirtyBatch("vit-ap", { db });
    assert.equal(pass1.skipped, 1, "must defer deletion when failureId changed within same ms");
    return db.store.get("campuses/vit-ap/meta/directoryDirty/pending/f1");
  })();

  assert.equal(marker2.failedAtMs, 1000);
  assert.notEqual(marker2.failureId, marker1.failureId);

  // Next pass reconciles the newer marker and deletes it
  const pass2 = await reconcileDirtyBatch("vit-ap", { db });
  assert.equal(pass2.repaired, 1);
  assert.equal(db.store.has("campuses/vit-ap/meta/directoryDirty/pending/f1"), false);
  assert.equal(db.store.get("campuses/vit-ap/meta/directory").faculties.f1.avgRating, 4.9);
});
