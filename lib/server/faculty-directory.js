/**
 * Server-side precomputed faculty directory read model.
 *
 * Reads the precomputed `campuses/{campusSlug}/meta/directory` document
 * (or its deterministic chunks when `chunked: true`) instead of scanning the
 * entire `faculties` collection. Never falls back to a full collection scan.
 *
 * Caching:
 * - In Next.js runtime: uses `unstable_cache` with a 300-second revalidation
 *   period and campus-specific cache tags (`faculty-directory:<campusSlug>`).
 * - Outside Next.js (e.g. `node --test` unit tests): uses an in-process
 *   TTL Map (300s) with in-flight deduplication and generation fencing.
 */

import crypto from "crypto";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { adminDb } from "../firebase/admin.js";
import { CAMPUS_SLUGS } from "../campus.js";
import { createLogger } from "../logger.js";

const log = createLogger("FacultyDirectory");

export const FACULTY_DIRECTORY_REVALIDATE_SECONDS = 300;
export const FACULTY_DIRECTORY_TTL_MS = FACULTY_DIRECTORY_REVALIDATE_SECONDS * 1000;

export class DirectoryNotReadyError extends Error {
  constructor(message = "Faculty directory is not ready.") {
    super(message);
    this.name = "DirectoryNotReadyError";
    this.statusCode = 503;
    this.code = "DIRECTORY_NOT_READY";
  }
}

export function getFacultyDirectoryCacheTag(campusSlug) {
  return `faculty-directory:${campusSlug}`;
}

// In-process fallback cache for non-Next runtimes (tests/CLI)
// campusSlug -> { data, expiresAt }
const cache = new Map();
// campusSlug -> Promise (in-flight read)
const inflight = new Map();
// campusSlug -> generation counter, bumped on invalidation
const generations = new Map();

/**
 * Converts Firestore values into plain JSON-safe values (Timestamps -> epoch ms).
 */
function toPlain(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (Array.isArray(value)) return value.map(toPlain);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = toPlain(v);
  return out;
}

// Explicit public contract: only these faculty fields are ever returned.
export const PUBLIC_FACULTY_FIELDS = [
  "name",
  "designation",
  "department",
  "photo",
  "avgRating",
  "avgAttendance",
  "avgCorrection",
  "avgTeaching",
  "avgApproachability",
  "reviewCount",
];

export function toPublicFaculty(id, data) {
  const out = { id };
  for (const field of PUBLIC_FACULTY_FIELDS) {
    if (Object.hasOwn(data, field)) out[field] = toPlain(data[field]);
  }
  return out;
}

function projectFacultyMap(facultiesMap) {
  if (!facultiesMap || typeof facultiesMap !== "object" || Array.isArray(facultiesMap)) {
    throw new DirectoryNotReadyError("Faculty directory payload is invalid.");
  }
  const result = [];
  for (const [id, entry] of Object.entries(facultiesMap)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new DirectoryNotReadyError("Faculty directory entry is invalid.");
    }
    const resolvedId = typeof entry.id === "string" && entry.id.trim() ? entry.id : id;
    result.push(toPublicFaculty(resolvedId, entry));
  }
  return result;
}

/**
 * Reads the precomputed directory for a campus from `meta/directory`
 * (and `generations/{generation}/chunks/*` if `chunked: true`).
 * Never falls back to scanning `collection("faculties")`.
 */
export async function readPrecomputedDirectory(campusSlug) {
  const manifestRef = adminDb
    .collection("campuses")
    .doc(campusSlug)
    .collection("meta")
    .doc("directory");

  const manifestSnap = await manifestRef.get();
  if (!manifestSnap.exists) {
    throw new DirectoryNotReadyError(
      `Precomputed faculty directory missing for campus '${campusSlug}'.`
    );
  }

  const manifest = manifestSnap.data();
  if (!manifest || typeof manifest !== "object" || typeof manifest.chunked !== "boolean") {
    throw new DirectoryNotReadyError(
      `Precomputed faculty directory manifest is invalid for campus '${campusSlug}'.`
    );
  }

  if (!manifest.chunked) {
    return projectFacultyMap(manifest.faculties);
  }

  if (
    typeof manifest.generation !== "string" ||
    !manifest.generation.trim() ||
    !Number.isInteger(manifest.chunkCount) ||
    manifest.chunkCount <= 0
  ) {
    throw new DirectoryNotReadyError(
      `Chunked faculty directory manifest is invalid for campus '${campusSlug}'.`
    );
  }

  const chunksCol = manifestRef
    .collection("generations")
    .doc(manifest.generation)
    .collection("chunks");

  const chunkSnaps = await Promise.all(
    Array.from({ length: manifest.chunkCount }, (_, i) => chunksCol.doc(String(i)).get())
  );

  const combined = [];
  for (const chunkSnap of chunkSnaps) {
    if (!chunkSnap.exists) {
      throw new DirectoryNotReadyError(
        `Missing faculty directory chunk for campus '${campusSlug}'.`
      );
    }
    const chunkData = chunkSnap.data();
    combined.push(...projectFacultyMap(chunkData?.faculties));
  }

  return combined;
}

let cachedNextCacheModule;
async function getNextCacheModule() {
  if (cachedNextCacheModule !== undefined) return cachedNextCacheModule;
  try {
    cachedNextCacheModule = await import("next/cache");
  } catch {
    cachedNextCacheModule = null;
  }
  return cachedNextCacheModule;
}

async function getCachedViaNext(campusSlug) {
  const nextCache = await getNextCacheModule();
  if (!nextCache || typeof nextCache.unstable_cache !== "function") {
    return null;
  }
  const cachedFn = nextCache.unstable_cache(
    async (slug) => readPrecomputedDirectory(slug),
    ["faculty-directory-v1", campusSlug],
    {
      revalidate: FACULTY_DIRECTORY_REVALIDATE_SECONDS,
      tags: [getFacultyDirectoryCacheTag(campusSlug)],
    }
  );
  return cachedFn(campusSlug);
}

/**
 * Returns the faculty list for a campus from the shared cache.
 * @param {string} campusSlug validated campus slug
 * @param {{ now?: number, useNextCache?: boolean }} [options]
 */
export async function getCachedFaculties(
  campusSlug,
  { now = Date.now(), useNextCache = Boolean(process.env.NEXT_RUNTIME) } = {}
) {
  if (useNextCache) {
    const nextResult = await getCachedViaNext(campusSlug);
    if (nextResult !== null) return nextResult;
  }

  const hit = cache.get(campusSlug);
  if (hit && hit.expiresAt > now) return hit.data;

  const pending = inflight.get(campusSlug);
  if (pending) return pending;

  const generation = generations.get(campusSlug) || 0;
  const promise = readPrecomputedDirectory(campusSlug)
    .then((data) => {
      if ((generations.get(campusSlug) || 0) === generation) {
        cache.set(campusSlug, { data, expiresAt: Date.now() + FACULTY_DIRECTORY_TTL_MS });
      }
      return data;
    })
    .finally(() => {
      if (inflight.get(campusSlug) === promise) inflight.delete(campusSlug);
    });

  inflight.set(campusSlug, promise);
  return promise;
}

/**
 * Invalidates cached directory data for one campus (or all campuses).
 * Uses Next.js 16 two-argument `revalidateTag(tag, { expire: 0 })` when running
 * inside Next.js or when `revalidateTagFn` is provided.
 */
export async function invalidateFacultyDirectory(
  campusSlug,
  { revalidateTagFn } = {}
) {
  const targets = campusSlug === undefined ? CAMPUS_SLUGS : [campusSlug];

  if (campusSlug === undefined) {
    for (const key of new Set([...cache.keys(), ...inflight.keys()])) {
      generations.set(key, (generations.get(key) || 0) + 1);
    }
    cache.clear();
    inflight.clear();
  } else {
    generations.set(campusSlug, (generations.get(campusSlug) || 0) + 1);
    cache.delete(campusSlug);
    inflight.delete(campusSlug);
  }

  let tagInvalidator = revalidateTagFn;
  if (!tagInvalidator && process.env.NEXT_RUNTIME) {
    const nextCache = await getNextCacheModule();
    if (nextCache && typeof nextCache.revalidateTag === "function") {
      tagInvalidator = nextCache.revalidateTag;
    }
  }

  if (typeof tagInvalidator === "function") {
    for (const slug of targets) {
      tagInvalidator(getFacultyDirectoryCacheTag(slug), { expire: 0 });
    }
  }
}

// ── Step 4: Post-Commit Directory Synchronization ────────────────────────────

// Per-instance manifest metadata cache: campusSlug -> { generation, chunked, chunkCount, chunkStrategy, chunkRanges }
const metaCache = new Map();

export function clearDirectoryMetaCache(campusSlug) {
  if (campusSlug === undefined) metaCache.clear();
  else metaCache.delete(campusSlug);
}

export function resolveChunkIndex(facultyId, meta) {
  if (!meta?.chunked) return null;
  if (meta.chunkStrategy === "sorted_ranges" && Array.isArray(meta.chunkRanges)) {
    const idx = meta.chunkRanges.findIndex(
      (r) => facultyId >= r.minId && facultyId <= r.maxId
    );
    if (idx !== -1) return idx;
    return facultyId < meta.chunkRanges[0].minId ? 0 : meta.chunkRanges.length - 1;
  }
  const hash = crypto.createHash("sha256").update(facultyId).digest("hex");
  return parseInt(hash.slice(0, 8), 16) % meta.chunkCount;
}

function extractMetaFromManifest(manifest) {
  return {
    generation: manifest.generation ?? null,
    chunked: Boolean(manifest.chunked),
    chunkCount: Number(manifest.chunkCount) || 0,
    chunkStrategy: manifest.chunkStrategy || "none",
    chunkRanges: Array.isArray(manifest.chunkRanges) ? manifest.chunkRanges : null,
  };
}

async function resolveTargetDirectoryRef(db, campusSlug, facultyId) {
  const campusRef = db.collection("campuses").doc(campusSlug);
  const manifestRef = campusRef.collection("meta").doc("directory");

  let meta = metaCache.get(campusSlug);
  if (!meta) {
    const manifestSnap = await manifestRef.get();
    if (!manifestSnap.exists) {
      throw new DirectoryNotReadyError(
        `Precomputed faculty directory missing for campus '${campusSlug}'.`
      );
    }
    meta = extractMetaFromManifest(manifestSnap.data() || {});
    metaCache.set(campusSlug, meta);
  }

  if (!meta.chunked) {
    return {
      targetRef: manifestRef,
      expectedGeneration: meta.generation,
      expectedChunked: false,
    };
  }

  const chunkIdx = resolveChunkIndex(facultyId, meta);
  const targetRef = manifestRef
    .collection("generations")
    .doc(meta.generation)
    .collection("chunks")
    .doc(String(chunkIdx));

  return {
    targetRef,
    expectedGeneration: meta.generation,
    expectedChunked: true,
  };
}

/**
 * Synchronizes a single faculty entry in the precomputed directory from the
 * authoritative `faculties/{facultyId}` document.
 *
 * Preserves the atomic `pendingEpoch` + `pending/{facultyId}` registration
 * protocol when a rebuild lock is active, and refreshes `metaCache` if
 * `directoryGeneration` changed across instances.
 */
export async function syncFacultyDirectoryEntry(
  campusSlug,
  facultyId,
  { db = adminDb, now = () => Date.now() } = {}
) {
  const campusRef = db.collection("campuses").doc(campusSlug);
  const facultyRef = campusRef.collection("faculties").doc(facultyId);
  const rebuildStateRef = campusRef.collection("meta").doc("directoryRebuild");
  const pendingCol = rebuildStateRef.collection("pending");

  for (let metaAttempt = 0; metaAttempt < 2; metaAttempt += 1) {
    const { targetRef, expectedGeneration, expectedChunked } = await resolveTargetDirectoryRef(
      db,
      campusSlug,
      facultyId
    );

    const outcome = await db.runTransaction(async (tx) => {
      const facultySnap = await tx.get(facultyRef);
      const rebuildSnap = await tx.get(rebuildStateRef);
      const rebuildData = rebuildSnap.exists ? rebuildSnap.data() : null;

      if (
        rebuildData?.directoryGeneration &&
        rebuildData.directoryGeneration !== expectedGeneration
      ) {
        return { staleMeta: true };
      }

      const dirSnap = await tx.get(targetRef);
      if (!dirSnap.exists) {
        return { staleMeta: true, missingDir: true };
      }

      const dirData = dirSnap.data();
      if (!expectedChunked && dirData?.chunked === true) {
        return { staleMeta: true };
      }
      if (expectedChunked && (!dirData?.faculties || typeof dirData.faculties !== "object")) {
        return { staleMeta: true, missingDir: true };
      }

      if (facultySnap.exists) {
        const entry = toPublicFaculty(facultyId, facultySnap.data());
        tx.update(targetRef, new FieldPath("faculties", facultyId), entry);
      }

      if (rebuildData && rebuildData.active === true) {
        tx.set(pendingCol.doc(facultyId), {
          facultyId,
          markedAtMs: now(),
        });
        tx.update(rebuildStateRef, {
          pendingEpoch: (Number(rebuildData.pendingEpoch) || 0) + 1,
        });
      }

      return { synced: true, pendingRegistered: Boolean(rebuildData?.active === true) };
    });

    if (outcome?.staleMeta) {
      metaCache.delete(campusSlug);
      if (metaAttempt === 1 && outcome.missingDir) {
        throw new DirectoryNotReadyError(
          `Precomputed directory target missing for campus '${campusSlug}'.`
        );
      }
      continue;
    }

    return outcome;
  }

  throw new DirectoryNotReadyError(
    `Unable to resolve precomputed directory generation for campus '${campusSlug}'.`
  );
}

const TRANSIENT_SYNC_CODES = new Set([10, 14, 4, "ABORTED", "UNAVAILABLE", "DEADLINE_EXCEEDED"]);

function isTransientSyncError(err) {
  return Boolean(
    err &&
      (TRANSIENT_SYNC_CODES.has(err.code) ||
        /ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED/i.test(err.message || ""))
  );
}

export async function recordDirectoryDirtyMarker(
  campusSlug,
  facultyId,
  reason,
  { db = adminDb, now = () => Date.now() } = {}
) {
  try {
    await db
      .collection("campuses")
      .doc(campusSlug)
      .collection("meta")
      .doc("directoryDirty")
      .collection("pending")
      .doc(facultyId)
      .set({
        facultyId,
        failureId: crypto.randomUUID(),
        failedAtMs: now(),
        reason: String(reason || "SYNC_FAILED"),
      });
    return true;
  } catch (dirtyErr) {
    log.error("Failed to write directoryDirty marker", {
      campusSlug,
      facultyId,
      message: dirtyErr?.message,
    });
    return false;
  }
}

/**
 * Bounded-retry, timeout-guarded wrapper around `syncFacultyDirectoryEntry`.
 * Never throws; records a durable dirty marker at
 * `campuses/{campusSlug}/meta/directoryDirty/pending/{facultyId}` on failure.
 */
export async function syncFacultyDirectoryEntrySafe(
  campusSlug,
  facultyId,
  {
    db = adminDb,
    timeoutMs = 5000,
    maxRetries = 2,
    baseDelayMs = 100,
    now = () => Date.now(),
  } = {}
) {
  const runWithRetries = async () => {
    let attempt = 0;
    for (;;) {
      try {
        return await syncFacultyDirectoryEntry(campusSlug, facultyId, { db, now });
      } catch (err) {
        if (attempt >= maxRetries || !isTransientSyncError(err)) {
          throw err;
        }
        attempt += 1;
        const jitter = Math.floor(Math.random() * 50);
        await new Promise((r) => setTimeout(r, baseDelayMs * attempt + jitter));
      }
    }
  };

  let timerId;
  const syncPromise = runWithRetries();
  // Prevent UnhandledPromiseRejection if timeout wins and syncPromise rejects later.
  syncPromise.catch(() => {});

  try {
    const result = await Promise.race([
      syncPromise,
      new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const err = new Error(`Directory sync timed out after ${timeoutMs}ms`);
          err.code = "SYNC_TIMEOUT";
          reject(err);
        }, timeoutMs);
        if (typeof timerId.unref === "function") timerId.unref();
      }),
    ]);
    return { ok: true, ...result };
  } catch (err) {
    const reason = String(err?.code || err?.name || "SYNC_FAILED");
    log.error("Directory aggregate sync failed", {
      campusSlug,
      facultyId,
      reason,
      message: err?.message,
    });
    await recordDirectoryDirtyMarker(campusSlug, facultyId, reason, { db, now });
    return { ok: false, reason };
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

/**
 * Reconciles one bounded batch of `campuses/{campusSlug}/meta/directoryDirty/pending/{facultyId}`
 * markers transactionally.
 *
 * - Queries up to `batchSize` candidate markers outside the transaction.
 * - Inside `db.runTransaction`, re-reads each marker, manifest, target chunk(s),
 *   and authoritative `faculties/{facultyId}` doc.
 * - If the marker changed between candidate selection and transactional read
 *   (e.g., newer `failedAtMs` or `reason`), updates from authoritative data
 *   only when safe or defers deletion if a newer failure arrived, and never
 *   silently deletes a changed marker without verifying latest state.
 * - If the faculty doc no longer exists, removes any stale directory entry
 *   via `FieldValue.delete()` (never recreates deleted faculty) and clears marker.
 */
export async function reconcileDirtyBatch(
  campusSlug,
  { db = adminDb, batchSize = 25, startAfterId = null, dryRun = false } = {}
) {
  const campusRef = db.collection("campuses").doc(campusSlug);
  const manifestRef = campusRef.collection("meta").doc("directory");
  const dirtyPendingCol = campusRef
    .collection("meta")
    .doc("directoryDirty")
    .collection("pending");
  const facultiesCol = campusRef.collection("faculties");

  let query = dirtyPendingCol.orderBy(FieldPath.documentId()).limit(batchSize);
  if (startAfterId) {
    query = query.startAfter(startAfterId);
  }

  const candidateSnap = await query.get();
  if (candidateSnap.empty) {
    return {
      candidates: 0,
      lastCandidateId: null,
      repaired: 0,
      skipped: 0,
      failed: 0,
    };
  }

  const lastCandidateId = candidateSnap.docs[candidateSnap.docs.length - 1].id;

  if (dryRun) {
    return {
      candidates: candidateSnap.docs.length,
      lastCandidateId,
      repaired: 0,
      skipped: candidateSnap.docs.length,
      failed: 0,
    };
  }

  const candidates = candidateSnap.docs.map((d) => ({
    id: d.id,
    ref: d.ref,
    snapshotData: d.data(),
  }));

  return db.runTransaction(async (tx) => {
    const manifestSnap = await tx.get(manifestRef);
    if (!manifestSnap.exists) {
      throw new DirectoryNotReadyError(
        `Precomputed faculty directory missing for campus '${campusSlug}'.`
      );
    }
    const manifest = manifestSnap.data();
    if (!manifest || typeof manifest !== "object" || typeof manifest.chunked !== "boolean") {
      throw new DirectoryNotReadyError(
        `Precomputed faculty directory manifest is invalid for campus '${campusSlug}'.`
      );
    }

    // Re-read candidate dirty markers inside the transaction
    const markerSnaps = await Promise.all(candidates.map((c) => tx.get(c.ref)));

    const toProcess = [];
    let skipped = 0;

    for (let i = 0; i < candidates.length; i += 1) {
      const markerSnap = markerSnaps[i];
      if (!markerSnap.exists) {
        skipped += 1;
        continue;
      }
      const markerData = markerSnap.data() || {};
      const candData = candidates[i].snapshotData || {};
      const hasAnyFailureId =
        typeof candData.failureId === "string" || typeof markerData.failureId === "string";
      const markerChanged = hasAnyFailureId
        ? markerData.failureId !== candData.failureId
        : candData.failedAtMs !== undefined &&
          markerData.failedAtMs !== undefined &&
          markerData.failedAtMs !== candData.failedAtMs;

      if (markerChanged) {
        // Marker changed between candidate selection and transactional read;
        // defer deletion to the next pass so the newer marker is not blindly removed.
        skipped += 1;
        continue;
      }
      toProcess.push(markerSnap);
    }

    if (toProcess.length === 0) {
      return {
        candidates: candidates.length,
        lastCandidateId,
        repaired: 0,
        skipped,
        failed: 0,
      };
    }

    // Read authoritative faculty docs
    const facultySnaps = await Promise.all(
      toProcess.map((m) => tx.get(facultiesCol.doc(m.id)))
    );

    // Resolve and read target directory doc(s)
    const targetDocMap = new Map();
    if (!manifest.chunked) {
      if (!manifest.faculties || typeof manifest.faculties !== "object" || Array.isArray(manifest.faculties)) {
        throw new DirectoryNotReadyError(
          `Precomputed faculty directory manifest is invalid for campus '${campusSlug}'.`
        );
      }
      targetDocMap.set("__manifest__", { ref: manifestRef, data: manifest });
    } else {
      if (
        typeof manifest.generation !== "string" ||
        !manifest.generation.trim() ||
        !Number.isInteger(manifest.chunkCount) ||
        manifest.chunkCount <= 0
      ) {
        throw new DirectoryNotReadyError(
          `Chunked faculty directory manifest is invalid for campus '${campusSlug}'.`
        );
      }
      const uniqueRefs = new Map();
      for (const m of toProcess) {
        const chunkIdx = resolveChunkIndex(m.id, manifest);
        const chunkRef = manifestRef
          .collection("generations")
          .doc(manifest.generation)
          .collection("chunks")
          .doc(String(chunkIdx));
        uniqueRefs.set(String(chunkIdx), chunkRef);
      }
      const chunkSnaps = await Promise.all(
        Array.from(uniqueRefs.entries()).map(async ([k, ref]) => [k, ref, await tx.get(ref)])
      );
      for (const [k, ref, snap] of chunkSnaps) {
        if (!snap.exists || !snap.data()?.faculties || typeof snap.data().faculties !== "object") {
          throw new DirectoryNotReadyError(
            `Missing or invalid faculty directory chunk '${k}' for campus '${campusSlug}'.`
          );
        }
        targetDocMap.set(k, { ref, data: snap.data() });
      }
    }

    let repaired = 0;

    for (let i = 0; i < toProcess.length; i += 1) {
      const marker = toProcess[i];
      const facultySnap = facultySnaps[i];
      const facultyId = marker.id;

      const target = manifest.chunked
        ? targetDocMap.get(String(resolveChunkIndex(facultyId, manifest)))
        : targetDocMap.get("__manifest__");

      if (facultySnap.exists) {
        const entry = toPublicFaculty(facultyId, facultySnap.data());
        tx.update(target.ref, new FieldPath("faculties", facultyId), entry);
        repaired += 1;
      } else {
        // Faculty doc no longer exists: never recreate; remove stale directory entry if present.
        if (target.data?.faculties && Object.hasOwn(target.data.faculties, facultyId)) {
          tx.update(target.ref, new FieldPath("faculties", facultyId), FieldValue.delete());
          repaired += 1;
        } else {
          log.warn("Dirty marker references deleted faculty not in directory; clearing marker", {
            campusSlug,
            facultyId,
          });
          skipped += 1;
        }
      }

      tx.delete(marker.ref);
    }

    return {
      candidates: candidates.length,
      lastCandidateId,
      repaired,
      skipped,
      failed: 0,
    };
  });
}

/**
 * Reconciles all `directoryDirty/pending` markers for a campus in bounded batches
 * with transient-error retries and remaining count reporting.
 */
export async function reconcileDirtyMarkers(
  campusSlug,
  {
    db = adminDb,
    batchSize = 25,
    maxRetries = 2,
    baseDelayMs = 100,
    dryRun = false,
  } = {}
) {
  let scanned = 0;
  let repaired = 0;
  let skipped = 0;
  let failed = 0;
  let startAfterId = null;

  for (;;) {
    let attempt = 0;
    let batchResult;
    for (;;) {
      try {
        batchResult = await reconcileDirtyBatch(campusSlug, {
          db,
          batchSize,
          startAfterId,
          dryRun,
        });
        break;
      } catch (err) {
        if (attempt >= maxRetries || !isTransientSyncError(err)) {
          log.error("Dirty marker batch reconciliation failed", {
            campusSlug,
            code: err?.code || err?.name,
            message: err?.message,
          });
          failed += 1;
          batchResult = null;
          break;
        }
        attempt += 1;
        const jitter = Math.floor(Math.random() * 50);
        await new Promise((r) => setTimeout(r, baseDelayMs * attempt + jitter));
      }
    }

    if (!batchResult) break;
    if (batchResult.candidates === 0) break;

    scanned += batchResult.candidates;
    repaired += batchResult.repaired;
    skipped += batchResult.skipped;
    failed += batchResult.failed;

    if (batchResult.candidates < batchSize) break;
    startAfterId = batchResult.lastCandidateId;
  }

  // Count any remaining markers
  const remainingSnap = await db
    .collection("campuses")
    .doc(campusSlug)
    .collection("meta")
    .doc("directoryDirty")
    .collection("pending")
    .limit(batchSize)
    .get();

  return {
    campusSlug,
    scanned,
    repaired,
    skipped,
    failed,
    remaining: remainingSnap.docs ? remainingSnap.docs.length : 0,
    hasMoreRemaining: (remainingSnap.docs?.length || 0) >= batchSize,
  };
}

let customSyncScheduler = null;

export function setDirectorySyncScheduler(fn) {
  customSyncScheduler = fn;
}

/**
 * Non-throwing error boundary that schedules post-response directory
 * synchronization using Next.js `after()` in Next.js runtime (or an injected
 * test scheduler). On scheduling failure, logs the error and records a durable
 * dirty marker without failing the committed review response.
 */
export async function scheduleDirectorySync(
  campusSlug,
  facultyId,
  { db = adminDb, now = () => Date.now() } = {}
) {
  try {
    if (typeof customSyncScheduler === "function") {
      return await customSyncScheduler(campusSlug, facultyId);
    }
    if (!process.env.NEXT_RUNTIME) {
      return;
    }
    const { after } = await import("next/server");
    after(() => syncFacultyDirectoryEntrySafe(campusSlug, facultyId));
  } catch (err) {
    const reason = String(err?.code || err?.name || "SCHEDULE_FAILED");
    log.error("Failed to schedule directory sync", {
      campusSlug,
      facultyId,
      reason,
      message: err?.message,
    });
    await recordDirectoryDirtyMarker(campusSlug, facultyId, reason, { db, now });
  }
}
