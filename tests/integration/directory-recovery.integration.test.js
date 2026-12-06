/**
 * Integration: Directory Rebuild, Sync, Verification, Repair & Reconciliation
 * against the real Firebase Firestore Emulator (real Firestore transactions,
 * FieldPath, FieldValue.delete(), and optimistic concurrency).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { adminDb } from "../../lib/firebase/admin.js";
import {
  syncFacultyDirectoryEntry,
  syncFacultyDirectoryEntrySafe,
  reconcileDirtyMarkers,
  clearDirectoryMetaCache,
  readPrecomputedDirectory,
  DirectoryNotReadyError,
} from "../../lib/server/faculty-directory.js";
import {
  acquireRebuildLock,
  publishDirectoryManifest,
  reconcilePendingBatch,
  releaseRebuildLock,
  rebuildCampusDirectory,
  reconcileCampusDirectory,
  verifyCampusDirectory,
  repairCampusDirectory,
  buildDirectoryPayload,
} from "../../scripts/rebuild-faculty-directory.mjs";

const CAMPUS = "vit-ap";

async function deleteCollection(colRef) {
  const snap = await colRef.get();
  for (const doc of snap.docs) {
    await doc.ref.delete();
  }
}

async function clearCampusData() {
  clearDirectoryMetaCache();
  const campusRef = adminDb.collection("campuses").doc(CAMPUS);
  await deleteCollection(campusRef.collection("faculties"));

  const metaRef = campusRef.collection("meta");
  const manifestRef = metaRef.doc("directory");
  const gensSnap = await manifestRef.collection("generations").get();
  for (const genDoc of gensSnap.docs) {
    await deleteCollection(genDoc.ref.collection("chunks"));
    await genDoc.ref.delete();
  }
  await deleteCollection(metaRef.doc("directoryRebuild").collection("pending"));
  await deleteCollection(metaRef.doc("directoryDirty").collection("pending"));
  await deleteCollection(metaRef);
}

test.beforeEach(async () => {
  await clearCampusData();
});

test.after(async () => {
  await clearCampusData();
});

test("[EMULATOR] full rebuild, dotted FieldPath sync, verify, and dry-run safety", async () => {
  const facCol = adminDb.collection("campuses").doc(CAMPUS).collection("faculties");
  await facCol.doc("f1").set({ name: "Dr. Alpha", avgRating: 4.2, reviewCount: 5 });
  await facCol.doc("f.dot").set({ name: "Prof. Dot", avgRating: 3.8, reviewCount: 2 });

  // Dry-run rebuild performs 0 writes
  const dryRes = await rebuildCampusDirectory(CAMPUS, { dryRun: true });
  assert.equal(dryRes.dryRun, true);
  await assert.rejects(() => readPrecomputedDirectory(CAMPUS), DirectoryNotReadyError);

  // Real rebuild against Firestore Emulator
  const rebuildRes = await rebuildCampusDirectory(CAMPUS, { rebuildId: "emu-rb-1" });
  assert.equal(rebuildRes.facultyCount, 2);
  assert.equal(rebuildRes.chunked, false);

  const verifyOk = await verifyCampusDirectory(CAMPUS);
  assert.equal(verifyOk.ok, true);
  assert.equal(verifyOk.scanned, 2);

  // Update dotted faculty and sync via real Firestore transaction + FieldPath
  await facCol.doc("f.dot").update({ avgRating: 4.9, reviewCount: 3 });
  await syncFacultyDirectoryEntry(CAMPUS, "f.dot");

  const list = await readPrecomputedDirectory(CAMPUS);
  const dotEntry = list.find((f) => f.id === "f.dot");
  assert.equal(dotEntry.avgRating, 4.9);
  assert.equal(dotEntry.reviewCount, 3);
});

test("[EMULATOR] concurrent rebuild lock + pendingEpoch + releaseRebuildLock + reconcilePendingBatch", async () => {
  const facCol = adminDb.collection("campuses").doc(CAMPUS).collection("faculties");
  await facCol.doc("f1").set({ name: "Dr. Alpha", avgRating: 4.0, reviewCount: 1 });

  await acquireRebuildLock(CAMPUS, { rebuildId: "emu-rb-lock" });
  const staged = buildDirectoryPayload(
    CAMPUS,
    { f1: { id: "f1", name: "Dr. Alpha", avgRating: 4.0, reviewCount: 1 } },
    "emu-rb-lock"
  );
  await publishDirectoryManifest(CAMPUS, "emu-rb-lock", staged);

  // Simulate concurrent review mutation committing and running sync while rebuild lock is active
  await facCol.doc("f1").update({ avgRating: 5.0, reviewCount: 2 });
  const syncRes = await syncFacultyDirectoryEntry(CAMPUS, "f1");
  assert.equal(syncRes.pendingRegistered, true);

  const lockSnap = await adminDb
    .collection("campuses")
    .doc(CAMPUS)
    .collection("meta")
    .doc("directoryRebuild")
    .get();
  assert.equal(lockSnap.data().pendingEpoch, 1);

  // Lock release must refuse while pending/f1 exists
  const rel1 = await releaseRebuildLock(CAMPUS, "emu-rb-lock");
  assert.equal(rel1.released, false);

  // Reconcile pending batch and release
  const rec = await reconcilePendingBatch(CAMPUS, "emu-rb-lock");
  assert.equal(rec.reconciled, 1);

  const rel2 = await releaseRebuildLock(CAMPUS, "emu-rb-lock");
  assert.equal(rel2.released, true);

  const list = await readPrecomputedDirectory(CAMPUS);
  assert.equal(list.find((f) => f.id === "f1").avgRating, 5.0);
});

test("[EMULATOR] dirty marker creation, bounded reconciliation, deleted faculty removal, verify & repair", async () => {
  const facCol = adminDb.collection("campuses").doc(CAMPUS).collection("faculties");
  await facCol.doc("f1").set({ name: "Dr. One", avgRating: 3.5, reviewCount: 2 });
  await facCol.doc("f2").set({ name: "Dr. Two", avgRating: 4.1, reviewCount: 3 });

  // Sync before manifest exists -> creates durable dirty marker for f1
  const failedSync = await syncFacultyDirectoryEntrySafe(CAMPUS, "f1", { maxRetries: 0 });
  assert.equal(failedSync.ok, false);
  assert.equal(failedSync.reason, "DIRECTORY_NOT_READY");

  // Rebuild initial directory, then introduce drift + deleted faculty + dirty markers
  await rebuildCampusDirectory(CAMPUS, { rebuildId: "emu-rb-dirty" });
  await facCol.doc("f1").update({ avgRating: 4.8, reviewCount: 4 });
  await facCol.doc("f2").delete(); // deleted faculty
  await facCol.doc("f3").set({ name: "Dr. Three", avgRating: 4.6, reviewCount: 1 }); // missing in dir

  // Write dirty markers for f1 (updated) and f2 (deleted)
  const dirtyCol = adminDb
    .collection("campuses")
    .doc(CAMPUS)
    .collection("meta")
    .doc("directoryDirty")
    .collection("pending");
  await dirtyCol.doc("f1").set({ facultyId: "f1", failedAtMs: 1000, reason: "SYNC_TIMEOUT" });
  await dirtyCol.doc("f2").set({ facultyId: "f2", failedAtMs: 1001, reason: "SYNC_TIMEOUT" });

  // Verify detects f1 (dirty), f2 (extra in dir), f3 (missing in dir) without writing
  const verifyBefore = await verifyCampusDirectory(CAMPUS, { batchSize: 1 });
  assert.equal(verifyBefore.ok, false);
  assert.deepEqual(verifyBefore.discrepancies.mismatched, ["f1"]);
  assert.deepEqual(verifyBefore.discrepancies.missingInDirectory, ["f3"]);
  assert.deepEqual(verifyBefore.discrepancies.extraInDirectory, ["f2"]);
  assert.equal(verifyBefore.dirtyRemaining, 2);

  // Dry-run reconcile & repair do not write
  const dryRec = await reconcileCampusDirectory(CAMPUS, { dryRun: true, batchSize: 1 });
  assert.equal(dryRec.remaining, 2);

  // Repair fixes all discrepancies and clears dirty markers in bounded batches (batchSize: 1)
  const repairRes = await repairCampusDirectory(CAMPUS, { batchSize: 1, verifyBatchSize: 1 });
  assert.equal(repairRes.failed, 0);
  assert.equal(repairRes.remaining, 0);

  const verifyAfter = await verifyCampusDirectory(CAMPUS);
  assert.equal(verifyAfter.ok, true);
  const list = await readPrecomputedDirectory(CAMPUS);
  assert.deepEqual(list.map((f) => f.id).sort(), ["f1", "f3"]);
  assert.equal(list.find((f) => f.id === "f1").avgRating, 4.8);
});

test("[EMULATOR] chunked directory rebuild, read, sync, dirty reconciliation, verify, and repair", async () => {
  const facCol = adminDb.collection("campuses").doc(CAMPUS).collection("faculties");

  // Seed 12 synthetic faculty documents (enough to force multi-chunking at safeDocByteLimit: 1200)
  for (let i = 1; i <= 12; i += 1) {
    const id = `fac-${String(i).padStart(2, "0")}`;
    await facCol.doc(id).set({
      name: `Professor Synthetic ${id}`,
      designation: "Associate Professor",
      department: "School of Computer Science",
      avgRating: 4.0,
      reviewCount: i,
    });
  }

  // 1. Chunked generation staging & manifest publication on real Firestore Emulator
  const rebuildRes = await rebuildCampusDirectory(CAMPUS, {
    rebuildId: "emu-chunked-rb",
    safeDocByteLimit: 1200,
  });
  assert.equal(rebuildRes.chunked, true);
  assert.ok(rebuildRes.chunkCount >= 2, `expected >= 2 chunks, got ${rebuildRes.chunkCount}`);

  const manifestSnap = await adminDb
    .collection("campuses")
    .doc(CAMPUS)
    .collection("meta")
    .doc("directory")
    .get();
  assert.equal(manifestSnap.data().chunked, true);
  assert.equal(manifestSnap.data().generation, "emu-chunked-rb");

  // 2. Reading the chunked directory via readPrecomputedDirectory
  const initialList = await readPrecomputedDirectory(CAMPUS);
  assert.equal(initialList.length, 12);

  // 3. syncFacultyDirectoryEntry against the chunked directory
  await facCol.doc("fac-03").update({ avgRating: 4.95, reviewCount: 15 });
  const syncRes = await syncFacultyDirectoryEntry(CAMPUS, "fac-03");
  assert.equal(syncRes.synced, true);

  const afterSync = await readPrecomputedDirectory(CAMPUS);
  assert.equal(afterSync.find((f) => f.id === "fac-03").avgRating, 4.95);
  assert.equal(afterSync.find((f) => f.id === "fac-03").reviewCount, 15);

  // 4. Dirty-marker reconciliation against the chunked directory (including deleted faculty)
  await facCol.doc("fac-05").update({ avgRating: 4.75, reviewCount: 20 });
  await facCol.doc("fac-12").delete();

  const dirtyCol = adminDb
    .collection("campuses")
    .doc(CAMPUS)
    .collection("meta")
    .doc("directoryDirty")
    .collection("pending");
  await dirtyCol.doc("fac-05").set({
    facultyId: "fac-05",
    failureId: "fail-05",
    failedAtMs: Date.now(),
    reason: "SYNC_TIMEOUT",
  });
  await dirtyCol.doc("fac-12").set({
    facultyId: "fac-12",
    failureId: "fail-12",
    failedAtMs: Date.now(),
    reason: "SYNC_TIMEOUT",
  });

  const recRes = await reconcileDirtyMarkers(CAMPUS, { batchSize: 1 });
  assert.equal(recRes.repaired, 2);
  assert.equal(recRes.remaining, 0);

  const afterRec = await readPrecomputedDirectory(CAMPUS);
  assert.equal(afterRec.length, 11);
  assert.equal(afterRec.find((f) => f.id === "fac-05").avgRating, 4.75);
  assert.equal(afterRec.find((f) => f.id === "fac-12"), undefined);

  // 5. verifyCampusDirectory detects controlled discrepancy (missing new doc + mismatched existing doc)
  await facCol.doc("fac-07").update({ avgRating: 2.5, reviewCount: 99 });
  await facCol.doc("fac-13").set({
    name: "Professor New fac-13",
    designation: "Assistant Professor",
    department: "ECE",
    avgRating: 4.4,
    reviewCount: 1,
  });

  const verifyBefore = await verifyCampusDirectory(CAMPUS, { batchSize: 5 });
  assert.equal(verifyBefore.ok, false);
  assert.deepEqual(verifyBefore.discrepancies.mismatched, ["fac-07"]);
  assert.deepEqual(verifyBefore.discrepancies.missingInDirectory, ["fac-13"]);

  // 6. repairCampusDirectory fixes controlled discrepancies in the chunked directory
  const repairRes = await repairCampusDirectory(CAMPUS, { batchSize: 1, verifyBatchSize: 5 });
  assert.equal(repairRes.failed, 0);
  assert.equal(repairRes.remaining, 0);

  const verifyAfter = await verifyCampusDirectory(CAMPUS);
  assert.equal(verifyAfter.ok, true);
  const finalList = await readPrecomputedDirectory(CAMPUS);
  assert.equal(finalList.length, 12);
  assert.equal(finalList.find((f) => f.id === "fac-07").avgRating, 2.5);
  assert.equal(finalList.find((f) => f.id === "fac-13").avgRating, 4.4);
});
