/**
 * Integration: precomputed server-side faculty directory + GET /api/faculties
 * against the Firestore Emulator (Admin SDK).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { adminDb } from "../../lib/firebase/admin.js";
import {
  readPrecomputedDirectory,
  getCachedFaculties,
  invalidateFacultyDirectory,
  DirectoryNotReadyError,
} from "../../lib/server/faculty-directory.js";
import { rebuildCampusDirectory } from "../../scripts/rebuild-faculty-directory.mjs";
import { GET } from "../../app/api/faculties/route.js";

const CAMPUS_A = "vit-ap";
const CAMPUS_B = "vit-b";
const col = (campus) => adminDb.collection("campuses").doc(campus).collection("faculties");

async function deleteCollection(colRef) {
  const snap = await colRef.get();
  await Promise.all(snap.docs.map((d) => d.ref.delete()));
}

async function clear(campus) {
  const campusRef = adminDb.collection("campuses").doc(campus);
  await deleteCollection(col(campus));
  const metaRef = campusRef.collection("meta");
  const gensSnap = await metaRef.doc("directory").collection("generations").get();
  for (const genDoc of gensSnap.docs) {
    await deleteCollection(genDoc.ref.collection("chunks"));
    await genDoc.ref.delete();
  }
  await deleteCollection(metaRef.doc("directoryRebuild").collection("pending"));
  await deleteCollection(metaRef.doc("directoryDirty").collection("pending"));
  await deleteCollection(metaRef);
}

test.beforeEach(async () => {
  await invalidateFacultyDirectory();
  await clear(CAMPUS_A);
  await clear(CAMPUS_B);
});

test.after(async () => {
  await invalidateFacultyDirectory();
  await clear(CAMPUS_A);
  await clear(CAMPUS_B);
});

test("Faculty Directory [INT] - missing manifest throws DirectoryNotReadyError and returns 503 without scanning faculties", async () => {
  await col(CAMPUS_A).doc("fac-1").set({ name: "Dr. Alpha", avgRating: 4.2 });

  await assert.rejects(() => readPrecomputedDirectory(CAMPUS_A), DirectoryNotReadyError);

  const res = await GET({ url: `http://localhost:3000/api/faculties?campusSlug=${CAMPUS_A}` });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.code, "DIRECTORY_NOT_READY");
});

test("Faculty Directory [INT] - rebuildCampusDirectory publishes manifest and readPrecomputedDirectory returns campus-scoped entries", async () => {
  await col(CAMPUS_A).doc("fac-1").set({ name: "Dr. Alpha", department: "CSE", avgRating: 4.2 });
  await col(CAMPUS_A).doc("fac-2").set({ name: "Prof. Beta", department: "ECE", avgRating: 3.9 });
  await col(CAMPUS_B).doc("fac-b").set({ name: "Other Campus" });

  await rebuildCampusDirectory(CAMPUS_A, { rebuildId: "int-rb-a" });
  await rebuildCampusDirectory(CAMPUS_B, { rebuildId: "int-rb-b" });

  const a = await readPrecomputedDirectory(CAMPUS_A);
  assert.deepEqual(a.map((f) => f.id).sort(), ["fac-1", "fac-2"]);
  assert.equal(a.find((f) => f.id === "fac-1").avgRating, 4.2);

  const b = await readPrecomputedDirectory(CAMPUS_B);
  assert.deepEqual(b.map((f) => f.id), ["fac-b"]);
});

test("Faculty Directory [INT] - GET route exposes only public fields with s-maxage=300", async () => {
  await adminDb
    .collection("campuses")
    .doc(CAMPUS_A)
    .collection("meta")
    .doc("directory")
    .set({
      schemaVersion: 1,
      campusSlug: CAMPUS_A,
      generation: "int-seeded",
      chunked: false,
      chunkStrategy: "none",
      chunkCount: 0,
      totalFaculties: 1,
      rebuiltAtMs: Date.now(),
      faculties: {
        "fac-1": {
          id: "fac-1",
          name: "Dr. Alpha",
          department: "CSE",
          avgRating: 4,
          reviewCount: 2,
          email: "alpha@vit.ac.in",
          phone: "123",
          internal: "x",
        },
      },
    });

  const res = await GET({ url: `http://localhost:3000/api/faculties?campusSlug=${CAMPUS_A}` });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=0, s-maxage=300");
  assert.deepEqual((await res.json()).faculties, [
    { id: "fac-1", name: "Dr. Alpha", department: "CSE", avgRating: 4, reviewCount: 2 },
  ]);
});

test("Faculty Directory [INT] - GET route serves manifest data, caches, and refreshes after invalidation", async () => {
  await col(CAMPUS_A).doc("fac-1").set({ name: "Dr. Alpha", avgRating: 3 });
  await rebuildCampusDirectory(CAMPUS_A, { rebuildId: "int-rb-1" });

  const url = `http://localhost:3000/api/faculties?campusSlug=${CAMPUS_A}`;
  const res1 = await GET({ url });
  assert.equal(res1.status, 200);
  assert.equal((await res1.json()).faculties[0].avgRating, 3);

  await col(CAMPUS_A).doc("fac-1").update({ avgRating: 5 });
  await rebuildCampusDirectory(CAMPUS_A, { rebuildId: "int-rb-2" });

  const cached = await (await GET({ url })).json();
  assert.equal(cached.faculties[0].avgRating, 3, "served from TTL cache");

  await invalidateFacultyDirectory(CAMPUS_A);
  const fresh = await (await GET({ url })).json();
  assert.equal(fresh.faculties[0].avgRating, 5);
  assert.equal((await getCachedFaculties(CAMPUS_A)).length, 1);
});
