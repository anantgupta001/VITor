/**
 * Admin Faculty Directory Rebuild & Measurement Utility for VITor.
 *
 * Step 1 + Step 2:
 *   - `--measure-only` (live Firestore read-only or `--input <backup-path>` offline)
 *   - Fenced rebuild with `rebuildId`, `lockEpoch`, `pendingEpoch`,
 *     generation-isolated chunk staging, bounded pending reconciliation,
 *     retry handling, and abandoned-rebuild takeover (`--force-takeover`).
 *
 * Usage:
 *   node --env-file=.env.local scripts/rebuild-faculty-directory.mjs --measure-only
 *   node scripts/rebuild-faculty-directory.mjs --measure-only --input <backup-path>
 *   node scripts/rebuild-faculty-directory.mjs --dry-run --campus all --confirm-production
 *   node scripts/rebuild-faculty-directory.mjs --emulator --campus all
 *   node --env-file=.env.local scripts/rebuild-faculty-directory.mjs --campus all --confirm-production
 */

import crypto from "crypto";
import { readFileSync, statSync, existsSync } from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { adminDb } from "../lib/firebase/admin.js";
import { CAMPUS_SLUGS, isValidCampus } from "../lib/campus.js";
import {
  PUBLIC_FACULTY_FIELDS,
  DirectoryNotReadyError,
  reconcileDirtyMarkers,
} from "../lib/server/faculty-directory.js";

export const SAFE_DOC_BYTE_LIMIT = 700 * 1024; // 716,800 bytes
export const TARGET_CHUNK_BYTES = 450_000;
export const MAX_FACULTIES_PER_DOC = 800;
export const MAX_CHUNKS = 16;
export const DEFAULT_LEASE_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_BATCH_SIZE = 25;
export const DEFAULT_MAX_RETRIES = 3;

export class RebuildInProgressError extends Error {
  constructor(message) {
    super(message);
    this.name = "RebuildInProgressError";
  }
}

export class RebuildLockLostError extends Error {
  constructor(message) {
    super(message);
    this.name = "RebuildLockLostError";
  }
}

export class SafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = "SafetyError";
  }
}

function toPlain(value) {
  if (value === null || typeof value !== "object") return value;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (Array.isArray(value)) return value.map(toPlain);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = toPlain(v);
  return out;
}

export function toPublicFaculty(id, data) {
  const out = { id };
  for (const field of PUBLIC_FACULTY_FIELDS) {
    if (Object.hasOwn(data, field)) out[field] = toPlain(data[field]);
  }
  return out;
}

function utf8ByteLength(obj) {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

export function sha256ChunkIndex(facultyId, chunkCount) {
  const hash = crypto.createHash("sha256").update(facultyId).digest("hex");
  const hashInt = parseInt(hash.slice(0, 8), 16);
  return hashInt % chunkCount;
}

export function resolveChunkIndex(facultyId, manifest) {
  if (!manifest?.chunked) return null;
  if (manifest.chunkStrategy === "sorted_ranges" && Array.isArray(manifest.chunkRanges)) {
    const idx = manifest.chunkRanges.findIndex(
      (r) => facultyId >= r.minId && facultyId <= r.maxId
    );
    if (idx !== -1) return idx;
    // If a new ID falls outside existing ranges, place in closest boundary chunk
    return facultyId < manifest.chunkRanges[0].minId
      ? 0
      : manifest.chunkRanges.length - 1;
  }
  return sha256ChunkIndex(facultyId, manifest.chunkCount);
}

export function validateSafeDocByteLimit(limit) {
  if (!Number.isInteger(limit) || limit < 256 || limit > SAFE_DOC_BYTE_LIMIT) {
    throw new Error(
      `Invalid safeDocByteLimit '${limit}': must be an integer between 256 and ${SAFE_DOC_BYTE_LIMIT}.`
    );
  }
  return limit;
}

export function validateMaxFacultiesPerDoc(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FACULTIES_PER_DOC) {
    throw new Error(
      `Invalid maxFacultiesPerDoc '${limit}': must be an integer between 1 and ${MAX_FACULTIES_PER_DOC}.`
    );
  }
  return limit;
}

function buildSortedRangeChunks(
  facultiesMap,
  nowMs,
  safeDocByteLimit = SAFE_DOC_BYTE_LIMIT,
  maxFacultiesPerDoc = MAX_FACULTIES_PER_DOC
) {
  const maxBinBytes = Math.min(600_000, Math.max(200, Math.floor(safeDocByteLimit * 0.85)));
  const sortedIds = Object.keys(facultiesMap).sort();
  const chunks = [];
  const chunkRanges = [];
  let currentBucket = {};
  let minId = null;
  let maxId = null;

  for (const id of sortedIds) {
    const candidate = { ...currentBucket, [id]: facultiesMap[id] };
    const candidateSize = utf8ByteLength({
      faculties: candidate,
      byteSize: 0,
      rebuiltAtMs: nowMs,
    });
    const currentCount = Object.keys(currentBucket).length;

    if (
      currentCount > 0 &&
      (candidateSize > maxBinBytes || currentCount >= maxFacultiesPerDoc)
    ) {
      chunks.push({
        faculties: currentBucket,
        byteSize: utf8ByteLength({ faculties: currentBucket, byteSize: 0, rebuiltAtMs: nowMs }),
        rebuiltAtMs: nowMs,
      });
      chunkRanges.push({ minId, maxId });
      currentBucket = { [id]: facultiesMap[id] };
      minId = id;
      maxId = id;
    } else {
      currentBucket = candidate;
      if (minId === null) minId = id;
      maxId = id;
    }
  }

  if (Object.keys(currentBucket).length > 0) {
    chunks.push({
      faculties: currentBucket,
      byteSize: utf8ByteLength({ faculties: currentBucket, byteSize: 0, rebuiltAtMs: nowMs }),
      rebuiltAtMs: nowMs,
    });
    chunkRanges.push({ minId, maxId });
  }

  return {
    chunkStrategy: "sorted_ranges",
    chunkCount: chunks.length,
    chunkRanges,
    chunks,
  };
}

export function buildDirectoryPayload(
  campusSlug,
  facultiesMap,
  generation,
  nowMs = Date.now(),
  {
    safeDocByteLimit = SAFE_DOC_BYTE_LIMIT,
    maxFacultiesPerDoc = MAX_FACULTIES_PER_DOC,
  } = {}
) {
  validateSafeDocByteLimit(safeDocByteLimit);
  validateMaxFacultiesPerDoc(maxFacultiesPerDoc);
  const effectiveTargetChunkBytes = Math.min(
    TARGET_CHUNK_BYTES,
    Math.max(200, Math.floor(safeDocByteLimit * 0.65))
  );
  const effectiveTargetChunkFaculties = Math.max(
    1,
    Math.floor(maxFacultiesPerDoc * 0.75)
  );

  const facultyCount = Object.keys(facultiesMap).length;
  const singleEnvelope = {
    schemaVersion: 1,
    campusSlug,
    generation,
    chunked: false,
    chunkStrategy: "none",
    chunkCount: 0,
    totalFaculties: facultyCount,
    byteSize: 0,
    rebuiltAtMs: nowMs,
    faculties: facultiesMap,
  };

  const totalByteSize = utf8ByteLength(singleEnvelope);
  singleEnvelope.byteSize = totalByteSize;

  if (totalByteSize <= safeDocByteLimit && facultyCount <= maxFacultiesPerDoc) {
    return {
      chunked: false,
      totalByteSize,
      manifest: singleEnvelope,
      chunks: [],
    };
  }

  // Deterministic SHA-256 modulo partitioning with per-chunk byte and entry-count guarantees
  const entries = Object.entries(facultiesMap);
  const startChunks = Math.max(
    2,
    Math.ceil(totalByteSize / effectiveTargetChunkBytes),
    Math.ceil(facultyCount / effectiveTargetChunkFaculties)
  );

  for (let n = startChunks; n <= MAX_CHUNKS; n += 1) {
    const buckets = Array.from({ length: n }, () => ({}));
    for (const [id, entry] of entries) {
      buckets[sha256ChunkIndex(id, n)][id] = entry;
    }

    const chunkDocs = buckets.map((bucket) => {
      const doc = { faculties: bucket, byteSize: 0, rebuiltAtMs: nowMs };
      doc.byteSize = utf8ByteLength(doc);
      return doc;
    });

    const largestChunkBytes = Math.max(...chunkDocs.map((c) => c.byteSize));
    const largestChunkCount = Math.max(...buckets.map((b) => Object.keys(b).length));
    if (largestChunkBytes <= safeDocByteLimit && largestChunkCount <= maxFacultiesPerDoc) {
      const manifest = {
        schemaVersion: 1,
        campusSlug,
        generation,
        chunked: true,
        chunkStrategy: "sha256_mod",
        chunkCount: n,
        totalFaculties: facultyCount,
        byteSize: totalByteSize,
        rebuiltAtMs: nowMs,
      };
      return {
        chunked: true,
        totalByteSize,
        largestChunkBytes,
        manifest,
        chunks: chunkDocs,
      };
    }
  }

  // Skew fallback: deterministic sorted-ID range bins
  const ranged = buildSortedRangeChunks(
    facultiesMap,
    nowMs,
    safeDocByteLimit,
    maxFacultiesPerDoc
  );
  const largestChunkBytes = Math.max(...ranged.chunks.map((c) => c.byteSize));
  const manifest = {
    schemaVersion: 1,
    campusSlug,
    generation,
    chunked: true,
    chunkStrategy: ranged.chunkStrategy,
    chunkCount: ranged.chunkCount,
    chunkRanges: ranged.chunkRanges,
    totalFaculties: facultyCount,
    byteSize: totalByteSize,
    rebuiltAtMs: nowMs,
  };

  return {
    chunked: true,
    totalByteSize,
    largestChunkBytes,
    manifest,
    chunks: ranged.chunks,
  };
}

function simulateChunking(facultiesMap, totalByteSize) {
  const built = buildDirectoryPayload("preview", facultiesMap, "preview", Date.now());
  if (!built.chunked) return null;
  return {
    chunkCount: built.manifest.chunkCount,
    largestChunkBytes: built.largestChunkBytes,
    chunkSizes: built.chunks.map((c) => c.byteSize),
    strategy: built.manifest.chunkStrategy,
  };
}

/**
 * Computes measurement metrics from an array of { id, ...data } faculty records.
 */
export function measureFacultyRecords(campusSlug, records) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }
  if (!Array.isArray(records)) {
    throw new Error(`Campus '${campusSlug}' faculty records must be an array.`);
  }

  const malformed = [];
  const facultiesMap = {};

  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
      malformed.push({ index: i, reason: "Record is not an object" });
      continue;
    }
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) {
      malformed.push({ index: i, reason: "Missing or empty string 'id'" });
      continue;
    }
    if (Object.hasOwn(facultiesMap, id)) {
      malformed.push({ index: i, id, reason: "Duplicate faculty 'id'" });
      continue;
    }
    facultiesMap[id] = toPublicFaculty(id, rec);
  }

  if (malformed.length > 0) {
    const preview = malformed
      .slice(0, 5)
      .map((m) => `index=${m.index}${m.id ? ` id=${m.id}` : ""}: ${m.reason}`)
      .join("; ");
    throw new Error(
      `Campus '${campusSlug}' has ${malformed.length} malformed/duplicate record(s): ${preview}`
    );
  }

  const facultyCount = Object.keys(facultiesMap).length;
  const nowMs = Date.now();
  const envelope = {
    schemaVersion: 1,
    campusSlug,
    generation: "measure-only-preview",
    chunked: false,
    chunkStrategy: "none",
    chunkCount: 0,
    totalFaculties: facultyCount,
    byteSize: 0,
    rebuiltAtMs: nowMs,
    faculties: facultiesMap,
  };

  const totalByteSize = utf8ByteLength(envelope);
  const fitsSingleDoc =
    totalByteSize <= SAFE_DOC_BYTE_LIMIT && facultyCount <= MAX_FACULTIES_PER_DOC;
  const chunking = fitsSingleDoc
    ? null
    : simulateChunking(facultiesMap, totalByteSize);

  return {
    campusSlug,
    facultyCount,
    totalByteSize,
    totalKB: +(totalByteSize / 1024).toFixed(2),
    fitsSingleDoc,
    safeLimitBytes: SAFE_DOC_BYTE_LIMIT,
    maxFacultiesPerDoc: MAX_FACULTIES_PER_DOC,
    chunking,
  };
}

/**
 * Strictly read-only live Firestore measurement of one campus.
 */
export async function measureCampusDirectory(campusSlug, { db = adminDb } = {}) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }

  const snap = await db
    .collection("campuses")
    .doc(campusSlug)
    .collection("faculties")
    .get();

  const records = snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  return measureFacultyRecords(campusSlug, records);
}

/**
 * Strictly read-only offline measurement from a local backup JSON file or
 * a `scripts/backup-firestore.mjs` backup directory.
 */
export function loadBackupByCampus(inputPath, campusesToMeasure) {
  const resolved = path.resolve(inputPath);
  if (!existsSync(resolved)) {
    throw new Error(`Backup path does not exist: '${resolved}'`);
  }

  const stat = statSync(resolved);
  const byCampus = {};

  if (stat.isDirectory()) {
    for (const slug of campusesToMeasure) {
      const file = path.join(resolved, "campuses", slug, "faculties.json");
      if (!existsSync(file)) {
        throw new Error(
          `Missing campus backup file for '${slug}': expected '${file}'`
        );
      }
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (!Array.isArray(parsed)) {
        throw new Error(`Expected JSON array in '${file}'`);
      }
      byCampus[slug] = parsed;
    }
    return byCampus;
  }

  const parsed = JSON.parse(readFileSync(resolved, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Backup JSON '${resolved}' must be an object keyed by campus slug or { campuses: { ... } }.`
    );
  }

  const rootCampuses =
    parsed.campuses && typeof parsed.campuses === "object"
      ? parsed.campuses
      : parsed;

  for (const slug of campusesToMeasure) {
    const entry = rootCampuses[slug];
    if (!entry) {
      throw new Error(`Backup JSON is missing required campus '${slug}'.`);
    }
    const rawFaculties = Array.isArray(entry)
      ? entry
      : entry && typeof entry === "object"
      ? entry.faculties
      : null;

    if (Array.isArray(rawFaculties)) {
      byCampus[slug] = rawFaculties.map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        const docId =
          typeof item.id === "string" && item.id.trim()
            ? item.id
            : typeof item.id === "number"
            ? String(item.id)
            : "";
        return item.data && typeof item.data === "object" && !Array.isArray(item.data)
          ? { ...item.data, id: docId }
          : { ...item, id: docId };
      });
    } else if (rawFaculties && typeof rawFaculties === "object") {
      byCampus[slug] = Object.entries(rawFaculties).map(([keyId, item]) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          return item;
        }
        const docId =
          typeof item.id === "string" && item.id.trim()
            ? item.id
            : typeof item.id === "number"
            ? String(item.id)
            : keyId;
        if (item.data && typeof item.data === "object" && !Array.isArray(item.data)) {
          return { ...item.data, id: docId };
        }
        return { ...item, id: docId };
      });
    } else {
      throw new Error(
        `Backup JSON for campus '${slug}' must have a faculties array or object.`
      );
    }
  }

  return byCampus;
}

// ── Step 2: Fenced Rebuild & Bounded Reconciliation ──────────────────────────

const TRANSIENT_CODES = new Set([10, 14, 4, "ABORTED", "UNAVAILABLE", "DEADLINE_EXCEEDED"]);

function isTransientError(err) {
  return Boolean(
    err &&
      (TRANSIENT_CODES.has(err.code) ||
        /ABORTED|UNAVAILABLE|DEADLINE_EXCEEDED/i.test(err.message || ""))
  );
}

async function withRetry(fn, { maxRetries = DEFAULT_MAX_RETRIES, baseDelayMs = 100 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof RebuildLockLostError || err instanceof RebuildInProgressError) {
        throw err;
      }
      if (attempt >= maxRetries || !isTransientError(err)) {
        throw err;
      }
      attempt += 1;
      const jitter = Math.floor(Math.random() * 50);
      await new Promise((r) => setTimeout(r, baseDelayMs * attempt + jitter));
    }
  }
}

function getDirectoryRefs(db, campusSlug) {
  const campusRef = db.collection("campuses").doc(campusSlug);
  const metaCol = campusRef.collection("meta");
  const manifestRef = metaCol.doc("directory");
  const rebuildStateRef = metaCol.doc("directoryRebuild");
  const pendingCol = rebuildStateRef.collection("pending");
  const facultiesCol = campusRef.collection("faculties");
  return { campusRef, manifestRef, rebuildStateRef, pendingCol, facultiesCol };
}

function getChunkRef(manifestRef, generation, chunkIndex) {
  return manifestRef
    .collection("generations")
    .doc(generation)
    .collection("chunks")
    .doc(String(chunkIndex));
}

/**
 * Acquires the fenced rebuild lock. Allows takeover if the prior lease expired
 * or `forceTakeover` is true, preserving any existing `pending/*` markers.
 */
export async function acquireRebuildLock(
  campusSlug,
  {
    db = adminDb,
    rebuildId = crypto.randomUUID(),
    forceTakeover = false,
    leaseMs = DEFAULT_LEASE_MS,
    now = () => Date.now(),
  } = {}
) {
  const { rebuildStateRef } = getDirectoryRefs(db, campusSlug);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(rebuildStateRef);
    const data = snap.exists ? snap.data() : {};
    const currentNow = now();

    if (
      data.active === true &&
      !forceTakeover &&
      typeof data.leaseExpiresAtMs === "number" &&
      currentNow <= data.leaseExpiresAtMs
    ) {
      throw new RebuildInProgressError(
        `Rebuild already active for '${campusSlug}' (rebuildId=${data.rebuildId}, leaseExpiresAtMs=${data.leaseExpiresAtMs}).`
      );
    }

    const nextEpoch = (Number(data.lockEpoch) || 0) + 1;
    const nextState = {
      active: true,
      rebuildId,
      lockEpoch: nextEpoch,
      pendingEpoch: Number(data.pendingEpoch) || 0,
      startedAtMs: currentNow,
      leaseExpiresAtMs: currentNow + leaseMs,
      directoryGeneration: data.directoryGeneration ?? null,
    };

    tx.set(rebuildStateRef, nextState);
    return {
      rebuildId,
      lockEpoch: nextEpoch,
      leaseExpiresAtMs: nextState.leaseExpiresAtMs,
      previousGeneration: data.directoryGeneration ?? null,
    };
  });
}

/**
 * Fenced lease renewal (heartbeat): verifies `rebuildId`, `lockEpoch`, and that
 * the current lease has not already expired before extending `leaseExpiresAtMs`.
 */
export async function renewRebuildLease(
  campusSlug,
  rebuildId,
  lockEpoch,
  { db = adminDb, leaseMs = DEFAULT_LEASE_MS, now = () => Date.now() } = {}
) {
  const { rebuildStateRef } = getDirectoryRefs(db, campusSlug);

  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(rebuildStateRef);
    const lockData = lockSnap.exists ? lockSnap.data() : null;
    const currentNow = now();

    if (
      !lockData ||
      lockData.active !== true ||
      lockData.rebuildId !== rebuildId ||
      lockData.lockEpoch !== lockEpoch
    ) {
      throw new RebuildLockLostError(
        `Cannot renew lease for '${campusSlug}': lock lost (expected=${rebuildId}@${lockEpoch}, actual=${lockData?.rebuildId}@${lockData?.lockEpoch}).`
      );
    }

    if (typeof lockData.leaseExpiresAtMs === "number" && currentNow > lockData.leaseExpiresAtMs) {
      throw new RebuildLockLostError(
        `Cannot renew expired lease for '${campusSlug}' (expiredAt=${lockData.leaseExpiresAtMs}, now=${currentNow}).`
      );
    }

    const nextLeaseExpiresAtMs = currentNow + leaseMs;
    tx.update(rebuildStateRef, { leaseExpiresAtMs: nextLeaseExpiresAtMs });
    return { leaseExpiresAtMs: nextLeaseExpiresAtMs };
  });
}

/**
 * Threshold-gated lease manager with optional background heartbeat for
 * long-running operations (e.g., collection scan, chunk staging).
 * Renews only when remaining lease time <= `renewWhenRemainingMs`.
 */
export function createLeaseManager({
  campusSlug,
  rebuildId,
  lockEpoch,
  initialLeaseExpiresAtMs,
  db = adminDb,
  leaseMs = DEFAULT_LEASE_MS,
  renewWhenRemainingMs = Math.max(10, Math.floor(leaseMs * 0.4)),
  heartbeatIntervalMs = Math.min(60_000, Math.max(20, Math.floor(leaseMs / 3))),
  maxRetries = DEFAULT_MAX_RETRIES,
  now = () => Date.now(),
}) {
  let leaseExpiresAtMs = initialLeaseExpiresAtMs;
  let lostError = null;
  let inflight = null;
  let timer = null;

  function assertHealthy() {
    if (lostError) throw lostError;
  }

  async function maybeRenew() {
    assertHealthy();
    if (leaseExpiresAtMs - now() > renewWhenRemainingMs) {
      return false;
    }
    if (inflight) {
      return inflight;
    }
    inflight = (async () => {
      try {
        const res = await withRetry(
          () =>
            renewRebuildLease(campusSlug, rebuildId, lockEpoch, {
              db,
              leaseMs,
              now,
            }),
          { maxRetries }
        );
        leaseExpiresAtMs = res.leaseExpiresAtMs;
        return true;
      } catch (err) {
        if (err instanceof RebuildLockLostError) {
          lostError = err;
          stop();
        }
        throw err;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      maybeRenew().catch(() => {
        // Error is captured in `lostError` if RebuildLockLostError
      });
    }, heartbeatIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
  }

  async function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (inflight) {
      await inflight.catch(() => {});
    }
  }

  return {
    start,
    stop,
    maybeRenew,
    assertHealthy,
    getLeaseExpiresAtMs: () => leaseExpiresAtMs,
  };
}

/**
 * Stages chunks (when chunked) under `generations/{rebuildId}/chunks/*`
 * without touching the live manifest or live chunks.
 */
export async function stageDirectoryChunks(
  campusSlug,
  rebuildId,
  stagedPayload,
  { db = adminDb, leaseManager = null } = {}
) {
  if (!stagedPayload.chunked || stagedPayload.chunks.length === 0) return;
  const { manifestRef } = getDirectoryRefs(db, campusSlug);

  for (let i = 0; i < stagedPayload.chunks.length; i += 1) {
    if (leaseManager) {
      leaseManager.assertHealthy();
      await leaseManager.maybeRenew();
    }
    const chunkRef = getChunkRef(manifestRef, rebuildId, i);
    await chunkRef.set(stagedPayload.chunks[i]);
  }
}

/**
 * Fenced manifest publish: verifies `rebuildId` still owns the lock before
 * updating `meta/directory` and `directoryGeneration`.
 */
export async function publishDirectoryManifest(
  campusSlug,
  rebuildId,
  stagedPayload,
  { db = adminDb } = {}
) {
  const { manifestRef, rebuildStateRef } = getDirectoryRefs(db, campusSlug);

  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(rebuildStateRef);
    const lockData = lockSnap.exists ? lockSnap.data() : null;

    if (!lockData || lockData.active !== true || lockData.rebuildId !== rebuildId) {
      throw new RebuildLockLostError(
        `Cannot publish manifest for '${campusSlug}': lock lost (expected=${rebuildId}, actual=${lockData?.rebuildId}).`
      );
    }

    tx.set(manifestRef, stagedPayload.manifest);
    tx.update(rebuildStateRef, { directoryGeneration: rebuildId });
    return { publishedGeneration: rebuildId };
  });
}

/**
 * Bounded pending-marker reconciliation batch:
 * 1. Queries candidate `pending/{facultyId}` IDs outside the transaction.
 * 2. Inside a fenced transaction, re-reads each `pending/{facultyId}` via `tx.get()`,
 *    skips missing markers, reads authoritative `facultyRef` and target directory doc(s),
 *    patches via `FieldPath("faculties", facultyId)`, and deletes only the read markers.
 */
export async function reconcilePendingBatch(
  campusSlug,
  rebuildId,
  { db = adminDb, batchSize = DEFAULT_BATCH_SIZE } = {}
) {
  const { manifestRef, rebuildStateRef, pendingCol, facultiesCol } = getDirectoryRefs(
    db,
    campusSlug
  );

  const candidateSnap = await pendingCol
    .orderBy(FieldPath.documentId())
    .limit(batchSize)
    .get();

  if (candidateSnap.empty) {
    return { candidates: 0, reconciled: 0 };
  }

  const candidateRefs = candidateSnap.docs.map((d) => d.ref);

  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(rebuildStateRef);
    const lockData = lockSnap.exists ? lockSnap.data() : null;

    if (!lockData || lockData.active !== true || lockData.rebuildId !== rebuildId) {
      throw new RebuildLockLostError(
        `Cannot reconcile pending batch for '${campusSlug}': lock lost.`
      );
    }

    const manifestSnap = await tx.get(manifestRef);
    if (!manifestSnap.exists) {
      throw new Error(`Manifest missing during reconciliation for '${campusSlug}'.`);
    }
    const manifest = manifestSnap.data();

    // Read all candidate pending markers inside the transaction
    const markerSnaps = await Promise.all(candidateRefs.map((ref) => tx.get(ref)));
    const activeMarkers = markerSnaps.filter((s) => s.exists);

    if (activeMarkers.length === 0) {
      return { candidates: candidateRefs.length, reconciled: 0 };
    }

    // Read authoritative faculty docs for existing markers
    const facultyRefs = activeMarkers.map((m) => facultiesCol.doc(m.id));
    const facultySnaps = await Promise.all(facultyRefs.map((ref) => tx.get(ref)));

    // Resolve and read any target chunk docs (if chunked; if single-doc, manifestSnap is already read)
    const targetDocMap = new Map();
    if (!manifest.chunked) {
      targetDocMap.set("__manifest__", { ref: manifestRef, data: manifest });
    } else {
      const uniqueRefs = new Map();
      for (const m of activeMarkers) {
        const chunkIdx = resolveChunkIndex(m.id, manifest);
        const chunkRef = getChunkRef(manifestRef, manifest.generation, chunkIdx);
        uniqueRefs.set(String(chunkIdx), chunkRef);
      }
      const chunkSnaps = await Promise.all(
        Array.from(uniqueRefs.entries()).map(async ([k, ref]) => [k, ref, await tx.get(ref)])
      );
      for (const [k, ref, snap] of chunkSnaps) {
        if (!snap.exists || !snap.data()?.faculties || typeof snap.data().faculties !== "object") {
          throw new DirectoryNotReadyError(
            `Missing or invalid faculty directory chunk '${k}' during reconciliation for '${campusSlug}'.`
          );
        }
        targetDocMap.set(k, { ref, data: snap.data() });
      }
    }

    // Apply updates and delete only the markers read and processed in this transaction
    let repaired = 0;
    let skipped = candidateRefs.length - activeMarkers.length;
    for (let i = 0; i < activeMarkers.length; i += 1) {
      const marker = activeMarkers[i];
      const facultySnap = facultySnaps[i];
      const facultyId = marker.id;

      const target = manifest.chunked
        ? targetDocMap.get(String(resolveChunkIndex(facultyId, manifest)))
        : targetDocMap.get("__manifest__");

      if (facultySnap.exists) {
        const entry = toPublicFaculty(facultyId, facultySnap.data());
        tx.update(target.ref, new FieldPath("faculties", facultyId), entry);
        repaired += 1;
      } else if (target.data?.faculties && Object.hasOwn(target.data.faculties, facultyId)) {
        tx.update(target.ref, new FieldPath("faculties", facultyId), FieldValue.delete());
        repaired += 1;
      } else {
        skipped += 1;
      }
      tx.delete(marker.ref);
    }

    return { candidates: candidateRefs.length, reconciled: activeMarkers.length, repaired, skipped };
  });
}

/**
 * Fenced lock release: checks `pendingCol.limit(1)` inside the transaction
 * alongside `rebuildStateRef` (`pendingEpoch` conflict detection).
 */
export async function releaseRebuildLock(
  campusSlug,
  rebuildId,
  { db = adminDb } = {}
) {
  const { rebuildStateRef, pendingCol } = getDirectoryRefs(db, campusSlug);

  return db.runTransaction(async (tx) => {
    const lockSnap = await tx.get(rebuildStateRef);
    const lockData = lockSnap.exists ? lockSnap.data() : null;

    if (!lockData || lockData.active !== true || lockData.rebuildId !== rebuildId) {
      throw new RebuildLockLostError(
        `Cannot release lock for '${campusSlug}': lock lost (expected=${rebuildId}, actual=${lockData?.rebuildId}).`
      );
    }

    const remaining = await tx.get(pendingCol.limit(1));
    if (!remaining.empty) {
      return { released: false };
    }

    tx.update(rebuildStateRef, {
      active: false,
      rebuildId: null,
      startedAtMs: null,
      leaseExpiresAtMs: null,
    });

    return { released: true };
  });
}

/**
 * Full fenced rebuild pipeline for one campus.
 */
export async function rebuildCampusDirectory(
  campusSlug,
  {
    db = adminDb,
    dryRun = false,
    forceTakeover = false,
    leaseMs = DEFAULT_LEASE_MS,
    renewWhenRemainingMs = Math.max(10, Math.floor(leaseMs * 0.4)),
    heartbeatIntervalMs = Math.min(60_000, Math.max(20, Math.floor(leaseMs / 3))),
    batchSize = DEFAULT_BATCH_SIZE,
    maxRetries = DEFAULT_MAX_RETRIES,
    safeDocByteLimit = SAFE_DOC_BYTE_LIMIT,
    maxFacultiesPerDoc = MAX_FACULTIES_PER_DOC,
    now = () => Date.now(),
    rebuildId = crypto.randomUUID(),
  } = {}
) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }
  validateSafeDocByteLimit(safeDocByteLimit);
  validateMaxFacultiesPerDoc(maxFacultiesPerDoc);

  const { facultiesCol } = getDirectoryRefs(db, campusSlug);

  if (dryRun) {
    const snap = await facultiesCol.get();
    const facultiesMap = {};
    for (const doc of snap.docs) {
      facultiesMap[doc.id] = toPublicFaculty(doc.id, doc.data());
    }
    const staged = buildDirectoryPayload(campusSlug, facultiesMap, rebuildId, now(), {
      safeDocByteLimit,
      maxFacultiesPerDoc,
    });
    return {
      campusSlug,
      dryRun: true,
      rebuildId,
      facultyCount: Object.keys(facultiesMap).length,
      chunked: staged.chunked,
      chunkCount: staged.manifest.chunkCount,
      totalByteSize: staged.totalByteSize,
    };
  }

  const lock = await withRetry(
    () =>
      acquireRebuildLock(campusSlug, {
        db,
        rebuildId,
        forceTakeover,
        leaseMs,
        now,
      }),
    { maxRetries }
  );

  const leaseManager = createLeaseManager({
    campusSlug,
    rebuildId,
    lockEpoch: lock.lockEpoch,
    initialLeaseExpiresAtMs: lock.leaseExpiresAtMs,
    db,
    leaseMs,
    renewWhenRemainingMs,
    heartbeatIntervalMs,
    maxRetries,
    now,
  });

  leaseManager.start();
  let staged;
  let facultiesMap;
  try {
    // Scan faculties & build payload (heartbeat keeps lease alive if scan is slow)
    const snap = await facultiesCol.get();
    leaseManager.assertHealthy();

    facultiesMap = {};
    for (const doc of snap.docs) {
      facultiesMap[doc.id] = toPublicFaculty(doc.id, doc.data());
    }
    staged = buildDirectoryPayload(campusSlug, facultiesMap, rebuildId, now(), {
      safeDocByteLimit,
      maxFacultiesPerDoc,
    });
    leaseManager.assertHealthy();

    // Stage isolated chunks (threshold-gated renewal per chunk + heartbeat)
    await withRetry(
      () => stageDirectoryChunks(campusSlug, rebuildId, staged, { db, leaseManager }),
      { maxRetries }
    );
    await leaseManager.maybeRenew();
  } finally {
    await leaseManager.stop();
  }

  // Fenced publish
  await withRetry(() => publishDirectoryManifest(campusSlug, rebuildId, staged, { db }), {
    maxRetries,
  });

  // Bounded pending reconciliation + fenced release loop
  let reconciledTotal = 0;
  for (;;) {
    let batchResult;
    do {
      await leaseManager.maybeRenew();
      batchResult = await withRetry(
        () => reconcilePendingBatch(campusSlug, rebuildId, { db, batchSize }),
        { maxRetries }
      );
      reconciledTotal += batchResult.reconciled;
    } while (batchResult.candidates > 0);

    const releaseResult = await withRetry(
      () => releaseRebuildLock(campusSlug, rebuildId, { db }),
      { maxRetries }
    );
    if (releaseResult.released) break;
  }

  return {
    campusSlug,
    dryRun: false,
    rebuildId,
    lockEpoch: lock.lockEpoch,
    facultyCount: Object.keys(facultiesMap).length,
    chunked: staged.chunked,
    chunkCount: staged.manifest.chunkCount,
    totalByteSize: staged.totalByteSize,
    reconciledPending: reconciledTotal,
  };
}

// ── Step 5A: Recovery, Verification & Repair ─────────────────────────────────

async function countSubcollectionDocs(colRef, batchSize = DEFAULT_BATCH_SIZE) {
  let total = 0;
  let startAfterId = null;
  for (;;) {
    let q = colRef.orderBy(FieldPath.documentId()).limit(batchSize);
    if (startAfterId) q = q.startAfter(startAfterId);
    const snap = await q.get();
    if (snap.empty) break;
    total += snap.docs.length;
    if (snap.docs.length < batchSize) break;
    startAfterId = snap.docs[snap.docs.length - 1].id;
  }
  return total;
}

async function readPublishedDirectoryMap(db, campusSlug) {
  const { manifestRef } = getDirectoryRefs(db, campusSlug);
  const manifestSnap = await manifestRef.get();
  if (!manifestSnap.exists) {
    return { valid: false, reason: "MISSING_MANIFEST", readsUsed: 1, map: null, manifest: null };
  }
  const manifest = manifestSnap.data();
  if (!manifest || typeof manifest !== "object" || typeof manifest.chunked !== "boolean") {
    return { valid: false, reason: "INVALID_MANIFEST", readsUsed: 1, map: null, manifest: null };
  }

  let readsUsed = 1;
  const map = {};

  if (!manifest.chunked) {
    if (!manifest.faculties || typeof manifest.faculties !== "object" || Array.isArray(manifest.faculties)) {
      return { valid: false, reason: "INVALID_FACULTIES_MAP", readsUsed, map: null, manifest };
    }
    for (const [id, entry] of Object.entries(manifest.faculties)) {
      if (!entry || typeof entry !== "object") {
        return { valid: false, reason: "INVALID_FACULTY_ENTRY", readsUsed, map: null, manifest };
      }
      const resolvedId = typeof entry.id === "string" && entry.id.trim() ? entry.id : id;
      map[resolvedId] = toPublicFaculty(resolvedId, entry);
    }
    return { valid: true, readsUsed, map, manifest };
  }

  if (
    typeof manifest.generation !== "string" ||
    !manifest.generation.trim() ||
    !Number.isInteger(manifest.chunkCount) ||
    manifest.chunkCount <= 0
  ) {
    return { valid: false, reason: "INVALID_CHUNKED_MANIFEST", readsUsed, map: null, manifest };
  }

  const chunkSnaps = await Promise.all(
    Array.from({ length: manifest.chunkCount }, (_, i) =>
      getChunkRef(manifestRef, manifest.generation, i).get()
    )
  );
  readsUsed += chunkSnaps.length;

  for (const chunkSnap of chunkSnaps) {
    if (!chunkSnap.exists) {
      return { valid: false, reason: "MISSING_CHUNK", readsUsed, map: null, manifest };
    }
    const chunkData = chunkSnap.data();
    if (!chunkData?.faculties || typeof chunkData.faculties !== "object") {
      return { valid: false, reason: "INVALID_CHUNK", readsUsed, map: null, manifest };
    }
    for (const [id, entry] of Object.entries(chunkData.faculties)) {
      if (!entry || typeof entry !== "object") {
        return { valid: false, reason: "INVALID_FACULTY_ENTRY", readsUsed, map: null, manifest };
      }
      const resolvedId = typeof entry.id === "string" && entry.id.trim() ? entry.id : id;
      map[resolvedId] = toPublicFaculty(resolvedId, entry);
    }
  }

  return { valid: true, readsUsed, map, manifest };
}

async function reconcileOrphanedPendingWhenIdle(
  campusSlug,
  { db = adminDb, batchSize = DEFAULT_BATCH_SIZE, maxRetries = DEFAULT_MAX_RETRIES } = {}
) {
  const { manifestRef, rebuildStateRef, pendingCol, facultiesCol } = getDirectoryRefs(
    db,
    campusSlug
  );

  let scanned = 0;
  let repaired = 0;
  let skipped = 0;
  let failed = 0;
  let startAfterId = null;

  for (;;) {
    let q = pendingCol.orderBy(FieldPath.documentId()).limit(batchSize);
    if (startAfterId) q = q.startAfter(startAfterId);
    const candidateSnap = await q.get();
    if (candidateSnap.empty) break;

    scanned += candidateSnap.docs.length;
    const lastId = candidateSnap.docs[candidateSnap.docs.length - 1].id;
    const candidateRefs = candidateSnap.docs.map((d) => d.ref);

    try {
      const batchRes = await withRetry(
        () =>
          db.runTransaction(async (tx) => {
            const lockSnap = await tx.get(rebuildStateRef);
            const lockData = lockSnap.exists ? lockSnap.data() : null;
            if (lockData?.active === true) {
              throw new RebuildInProgressError(
                `Rebuild became active during idle pending reconciliation for '${campusSlug}'.`
              );
            }

            const manifestSnap = await tx.get(manifestRef);
            if (!manifestSnap.exists) {
              throw new DirectoryNotReadyError(
                `Precomputed faculty directory missing for campus '${campusSlug}'.`
              );
            }
            const manifest = manifestSnap.data();

            const markerSnaps = await Promise.all(candidateRefs.map((ref) => tx.get(ref)));
            const activeMarkers = markerSnaps.filter((s) => s.exists);
            let localSkipped = candidateRefs.length - activeMarkers.length;
            if (activeMarkers.length === 0) {
              return { repaired: 0, skipped: localSkipped };
            }

            const facultySnaps = await Promise.all(
              activeMarkers.map((m) => tx.get(facultiesCol.doc(m.id)))
            );

            const targetDocMap = new Map();
            if (!manifest.chunked) {
              targetDocMap.set("__manifest__", { ref: manifestRef, data: manifest });
            } else {
              const uniqueRefs = new Map();
              for (const m of activeMarkers) {
                const chunkIdx = resolveChunkIndex(m.id, manifest);
                uniqueRefs.set(
                  String(chunkIdx),
                  getChunkRef(manifestRef, manifest.generation, chunkIdx)
                );
              }
              const chunkSnaps = await Promise.all(
                Array.from(uniqueRefs.entries()).map(async ([k, ref]) => [k, ref, await tx.get(ref)])
              );
              for (const [k, ref, snap] of chunkSnaps) {
                if (!snap.exists || !snap.data()?.faculties) {
                  throw new DirectoryNotReadyError(
                    `Missing directory chunk '${k}' for campus '${campusSlug}'.`
                  );
                }
                targetDocMap.set(k, { ref, data: snap.data() });
              }
            }

            let localRepaired = 0;
            for (let i = 0; i < activeMarkers.length; i += 1) {
              const marker = activeMarkers[i];
              const facultySnap = facultySnaps[i];
              const facultyId = marker.id;
              const target = manifest.chunked
                ? targetDocMap.get(String(resolveChunkIndex(facultyId, manifest)))
                : targetDocMap.get("__manifest__");

              if (facultySnap.exists) {
                tx.update(
                  target.ref,
                  new FieldPath("faculties", facultyId),
                  toPublicFaculty(facultyId, facultySnap.data())
                );
                localRepaired += 1;
              } else if (target.data?.faculties && Object.hasOwn(target.data.faculties, facultyId)) {
                tx.update(target.ref, new FieldPath("faculties", facultyId), FieldValue.delete());
                localRepaired += 1;
              } else {
                localSkipped += 1;
              }
              tx.delete(marker.ref);
            }

            return { repaired: localRepaired, skipped: localSkipped };
          }),
        { maxRetries }
      );
      repaired += batchRes.repaired;
      skipped += batchRes.skipped;
    } catch {
      failed += 1;
      break;
    }

    if (candidateSnap.docs.length < batchSize) break;
    startAfterId = lastId;
  }

  return { scanned, repaired, skipped, failed };
}

/**
 * Reconciles both `directoryDirty/pending` and `directoryRebuild/pending` markers
 * for a campus without full faculty collection scans.
 */
export async function reconcileCampusDirectory(
  campusSlug,
  {
    db = adminDb,
    batchSize = DEFAULT_BATCH_SIZE,
    maxRetries = DEFAULT_MAX_RETRIES,
    dryRun = false,
    forceTakeover = false,
    leaseMs = DEFAULT_LEASE_MS,
    now = () => Date.now(),
    rebuildId = crypto.randomUUID(),
  } = {}
) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }

  const dirtyRes = await reconcileDirtyMarkers(campusSlug, {
    db,
    batchSize,
    maxRetries,
    dryRun,
  });

  const { rebuildStateRef, pendingCol } = getDirectoryRefs(db, campusSlug);
  const rebuildSnap = await rebuildStateRef.get();
  const rebuildData = rebuildSnap.exists ? rebuildSnap.data() : null;

  let rebuildScanned = 0;
  let rebuildRepaired = 0;
  let rebuildSkipped = 0;
  let rebuildFailed = 0;

  if (dryRun) {
    rebuildScanned = await countSubcollectionDocs(pendingCol, batchSize);
    rebuildSkipped = rebuildScanned;
  } else if (rebuildData?.active === true) {
    const expired =
      typeof rebuildData.leaseExpiresAtMs === "number" && now() > rebuildData.leaseExpiresAtMs;
    if (!expired && !forceTakeover) {
      // Respect active rebuild owning its lease; do not steal its lock.
      rebuildSkipped = await countSubcollectionDocs(pendingCol, batchSize);
    } else {
      // Abandoned rebuild: acquire fenced lock (preserving pending/*), reconcile, and release.
      // Pass caller's actual `forceTakeover` so acquireRebuildLock's transaction remains the
      // authority if a fresh active lock was acquired after the pre-tx read.
      try {
        const lock = await withRetry(
          () =>
            acquireRebuildLock(campusSlug, {
              db,
              rebuildId,
              forceTakeover,
              leaseMs,
              now,
            }),
          { maxRetries }
        );
        const leaseManager = createLeaseManager({
          campusSlug,
          rebuildId,
          lockEpoch: lock.lockEpoch,
          initialLeaseExpiresAtMs: lock.leaseExpiresAtMs,
          db,
          leaseMs,
          maxRetries,
          now,
        });

        for (;;) {
          let batchRes;
          do {
            await leaseManager.maybeRenew();
            batchRes = await withRetry(
              () => reconcilePendingBatch(campusSlug, rebuildId, { db, batchSize }),
              { maxRetries }
            );
            rebuildScanned += batchRes.candidates;
            rebuildRepaired += batchRes.repaired;
            rebuildSkipped += batchRes.skipped;
          } while (batchRes.candidates > 0);

          const releaseRes = await withRetry(
            () => releaseRebuildLock(campusSlug, rebuildId, { db }),
            { maxRetries }
          );
          if (releaseRes.released) break;
        }
      } catch {
        rebuildFailed += 1;
      }
    }
  } else {
    const idleRes = await reconcileOrphanedPendingWhenIdle(campusSlug, {
      db,
      batchSize,
      maxRetries,
    });
    rebuildScanned = idleRes.scanned;
    rebuildRepaired = idleRes.repaired;
    rebuildSkipped = idleRes.skipped;
    rebuildFailed = idleRes.failed;
  }

  const dirtyRemaining = await countSubcollectionDocs(
    db.collection("campuses").doc(campusSlug).collection("meta").doc("directoryDirty").collection("pending"),
    batchSize
  );
  const rebuildRemaining = await countSubcollectionDocs(pendingCol, batchSize);

  return {
    campusSlug,
    dryRun,
    scanned: dirtyRes.scanned + rebuildScanned,
    repaired: dirtyRes.repaired + rebuildRepaired,
    skipped: dirtyRes.skipped + rebuildSkipped,
    failed: dirtyRes.failed + rebuildFailed,
    remaining: dirtyRemaining + rebuildRemaining,
    dirtyRemaining,
    rebuildRemaining,
  };
}

/**
 * Strictly read-only verification comparing published directory against
 * authoritative `faculties` records using bounded pagination.
 */
export async function verifyCampusDirectory(
  campusSlug,
  { db = adminDb, batchSize = 250, markerBatchSize = DEFAULT_BATCH_SIZE } = {}
) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }

  const { facultiesCol, pendingCol } = getDirectoryRefs(db, campusSlug);
  const dirtyCol = db
    .collection("campuses")
    .doc(campusSlug)
    .collection("meta")
    .doc("directoryDirty")
    .collection("pending");

  const dirState = await readPublishedDirectoryMap(db, campusSlug);
  let readsUsed = dirState.readsUsed;

  const dirtyRemaining = await countSubcollectionDocs(dirtyCol, markerBatchSize);
  const rebuildRemaining = await countSubcollectionDocs(pendingCol, markerBatchSize);
  readsUsed += dirtyRemaining + rebuildRemaining;

  const missingInDirectory = [];
  const mismatched = [];
  const seenFacultyIds = new Set();
  let scanned = 0;
  let startAfterId = null;

  for (;;) {
    let q = facultiesCol.orderBy(FieldPath.documentId()).limit(batchSize);
    if (startAfterId) q = q.startAfter(startAfterId);
    const snap = await q.get();
    if (snap.empty) break;

    readsUsed += snap.docs.length;
    scanned += snap.docs.length;

    if (dirState.valid) {
      for (const doc of snap.docs) {
        seenFacultyIds.add(doc.id);
        const authoritative = toPublicFaculty(doc.id, doc.data());
        const published = dirState.map[doc.id];
        if (!published) {
          missingInDirectory.push(doc.id);
        } else if (JSON.stringify(authoritative) !== JSON.stringify(published)) {
          mismatched.push(doc.id);
        }
      }
    }

    if (snap.docs.length < batchSize) break;
    startAfterId = snap.docs[snap.docs.length - 1].id;
  }

  const extraInDirectory = dirState.valid
    ? Object.keys(dirState.map).filter((id) => !seenFacultyIds.has(id))
    : [];

  const totalDiscrepancies =
    missingInDirectory.length + mismatched.length + extraInDirectory.length;

  return {
    campusSlug,
    manifestValid: dirState.valid,
    manifestReason: dirState.reason || null,
    scanned,
    discrepancies: {
      missingInDirectory,
      mismatched,
      extraInDirectory,
      total: totalDiscrepancies,
    },
    dirtyRemaining,
    rebuildRemaining,
    readsUsed,
    ok: dirState.valid && totalDiscrepancies === 0 && dirtyRemaining === 0 && rebuildRemaining === 0,
  };
}

/**
 * Repairs discrepancies detected by verification in bounded batches,
 * then reconciles any dirty/pending markers. Never writes when `dryRun: true`.
 */
export async function repairCampusDirectory(
  campusSlug,
  {
    db = adminDb,
    batchSize = DEFAULT_BATCH_SIZE,
    verifyBatchSize = 250,
    maxRetries = DEFAULT_MAX_RETRIES,
    dryRun = false,
    forceTakeover = false,
    leaseMs = DEFAULT_LEASE_MS,
    now = () => Date.now(),
  } = {}
) {
  if (!isValidCampus(campusSlug)) {
    throw new Error(`Invalid campus slug: '${campusSlug}'`);
  }

  const verification = await verifyCampusDirectory(campusSlug, {
    db,
    batchSize: verifyBatchSize,
    markerBatchSize: batchSize,
  });

  if (!verification.manifestValid) {
    return {
      campusSlug,
      dryRun,
      scanned: verification.scanned,
      repaired: 0,
      skipped: 0,
      failed: 1,
      remaining:
        verification.discrepancies.total +
        verification.dirtyRemaining +
        verification.rebuildRemaining +
        1,
      manifestReason: verification.manifestReason,
    };
  }

  const idsToRepair = Array.from(
    new Set([
      ...verification.discrepancies.missingInDirectory,
      ...verification.discrepancies.mismatched,
      ...verification.discrepancies.extraInDirectory,
    ])
  );

  if (dryRun) {
    return {
      campusSlug,
      dryRun: true,
      scanned: verification.scanned,
      repaired: 0,
      skipped: idsToRepair.length + verification.dirtyRemaining + verification.rebuildRemaining,
      failed: 0,
      remaining: idsToRepair.length + verification.dirtyRemaining + verification.rebuildRemaining,
    };
  }

  const { manifestRef, facultiesCol } = getDirectoryRefs(db, campusSlug);
  let repaired = 0;
  let skipped = 0;
  let failed = 0;

  for (let offset = 0; offset < idsToRepair.length; offset += batchSize) {
    const batchIds = idsToRepair.slice(offset, offset + batchSize);
    try {
      const batchRes = await withRetry(
        () =>
          db.runTransaction(async (tx) => {
            const manifestSnap = await tx.get(manifestRef);
            if (!manifestSnap.exists) {
              throw new DirectoryNotReadyError(
                `Precomputed faculty directory missing for campus '${campusSlug}'.`
              );
            }
            const manifest = manifestSnap.data();
            const facultySnaps = await Promise.all(
              batchIds.map((id) => tx.get(facultiesCol.doc(id)))
            );

            const targetDocMap = new Map();
            if (!manifest.chunked) {
              targetDocMap.set("__manifest__", { ref: manifestRef, data: manifest });
            } else {
              const uniqueRefs = new Map();
              for (const id of batchIds) {
                const chunkIdx = resolveChunkIndex(id, manifest);
                uniqueRefs.set(
                  String(chunkIdx),
                  getChunkRef(manifestRef, manifest.generation, chunkIdx)
                );
              }
              const chunkSnaps = await Promise.all(
                Array.from(uniqueRefs.entries()).map(async ([k, ref]) => [k, ref, await tx.get(ref)])
              );
              for (const [k, ref, snap] of chunkSnaps) {
                if (!snap.exists || !snap.data()?.faculties) {
                  throw new DirectoryNotReadyError(
                    `Missing chunk '${k}' during repair for '${campusSlug}'.`
                  );
                }
                targetDocMap.set(k, { ref, data: snap.data() });
              }
            }

            let localRepaired = 0;
            let localSkipped = 0;
            for (let i = 0; i < batchIds.length; i += 1) {
              const id = batchIds[i];
              const facultySnap = facultySnaps[i];
              const target = manifest.chunked
                ? targetDocMap.get(String(resolveChunkIndex(id, manifest)))
                : targetDocMap.get("__manifest__");

              if (facultySnap.exists) {
                tx.update(
                  target.ref,
                  new FieldPath("faculties", id),
                  toPublicFaculty(id, facultySnap.data())
                );
                localRepaired += 1;
              } else if (target.data?.faculties && Object.hasOwn(target.data.faculties, id)) {
                tx.update(target.ref, new FieldPath("faculties", id), FieldValue.delete());
                localRepaired += 1;
              } else {
                localSkipped += 1;
              }
            }
            return { repaired: localRepaired, skipped: localSkipped };
          }),
        { maxRetries }
      );
      repaired += batchRes.repaired;
      skipped += batchRes.skipped;
    } catch {
      failed += 1;
    }
  }

  const rec = await reconcileCampusDirectory(campusSlug, {
    db,
    batchSize,
    maxRetries,
    dryRun: false,
    forceTakeover,
    leaseMs,
    now,
  });

  const postCheck = await verifyCampusDirectory(campusSlug, {
    db,
    batchSize: verifyBatchSize,
    markerBatchSize: batchSize,
  });

  return {
    campusSlug,
    dryRun: false,
    scanned: verification.scanned,
    repaired: repaired + rec.repaired,
    skipped: skipped + rec.skipped,
    failed: failed + rec.failed,
    remaining:
      postCheck.discrepancies.total + postCheck.dirtyRemaining + postCheck.rebuildRemaining,
  };
}

// ── CLI Entrypoint ───────────────────────────────────────────────────────────

function parseArgs(argv) {
  const measureOnly = argv.includes("--measure-only");
  const reconcile = argv.includes("--reconcile");
  const verify = argv.includes("--verify");
  const repair = argv.includes("--repair");
  const dryRun = argv.includes("--dry-run");
  const forceTakeover = argv.includes("--force-takeover");
  const isEmulator = argv.includes("--emulator");
  const confirmProduction = argv.includes("--confirm-production");
  const campusIdx = argv.indexOf("--campus");
  const campusArg = campusIdx !== -1 ? argv[campusIdx + 1] : "all";
  const inputIdx = argv.indexOf("--input");
  const inputPath = inputIdx !== -1 ? argv[inputIdx + 1] : null;
  return {
    measureOnly,
    reconcile,
    verify,
    repair,
    dryRun,
    forceTakeover,
    isEmulator,
    confirmProduction,
    campusArg,
    inputPath,
  };
}

export function validateCliSafety(opts, env = process.env) {
  const emulatorHost =
    typeof env?.FIRESTORE_EMULATOR_HOST === "string"
      ? env.FIRESTORE_EMULATOR_HOST.trim()
      : "";

  if (opts.isEmulator && opts.confirmProduction) {
    throw new SafetyError(
      "Conflicting flags: --emulator and --confirm-production cannot be used together."
    );
  }

  if (opts.isEmulator && !emulatorHost) {
    throw new SafetyError(
      "SAFETY ERROR: --emulator requires FIRESTORE_EMULATOR_HOST to be set; refusing to connect to production Firestore."
    );
  }

  if (opts.confirmProduction && emulatorHost) {
    throw new SafetyError(
      "SAFETY ERROR: --confirm-production cannot be used when FIRESTORE_EMULATOR_HOST is set."
    );
  }

  if (opts.measureOnly && (opts.dryRun || opts.reconcile || opts.verify || opts.repair)) {
    throw new SafetyError(
      "Conflicting flags: --measure-only cannot be combined with --dry-run, --reconcile, --verify, or --repair."
    );
  }

  if (opts.reconcile && (opts.verify || opts.repair)) {
    throw new SafetyError(
      "Conflicting flags: --reconcile cannot be combined with --verify or --repair."
    );
  }

  if (opts.measureOnly) {
    if (opts.confirmProduction || opts.forceTakeover) {
      throw new SafetyError(
        "Conflicting flags: --measure-only is strictly read-only and cannot be combined with write flags."
      );
    }
    return { mode: "measure", allowWrites: false };
  }

  // Standalone --verify (without --repair) is strictly read-only.
  if (opts.verify && !opts.repair) {
    if (opts.forceTakeover) {
      throw new SafetyError(
        "Conflicting flags: --verify alone is read-only and cannot be combined with --force-takeover."
      );
    }
    return { mode: "verify", allowWrites: false };
  }

  const mode = opts.reconcile
    ? "reconcile"
    : opts.repair
    ? "repair"
    : "rebuild";

  if (opts.dryRun) {
    // --dry-run NEVER performs Firestore writes regardless of other flags.
    return { mode, dryRun: true, allowWrites: false };
  }

  // Write mode (rebuild, reconcile, repair): requires verified emulator OR confirmed production.
  if (!opts.isEmulator && !opts.confirmProduction) {
    throw new SafetyError(
      `SAFETY ERROR: ${mode} write operation requires --emulator (with FIRESTORE_EMULATOR_HOST) or --confirm-production (or --dry-run).`
    );
  }

  return {
    mode,
    dryRun: false,
    allowWrites: true,
    target: opts.isEmulator ? "emulator-write" : "production-write",
  };
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const campuses = opts.campusArg === "all" ? CAMPUS_SLUGS : [opts.campusArg];

  for (const slug of campuses) {
    if (!isValidCampus(slug)) {
      console.error(`Invalid --campus value: '${slug}'`);
      process.exit(1);
    }
  }

  let safety;
  try {
    safety = validateCliSafety(opts, process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  if (safety.mode === "measure") {
    (async () => {
      const modeLabel = opts.inputPath
        ? `OFFLINE BACKUP (${path.resolve(opts.inputPath)})`
        : "LIVE FIRESTORE READ-ONLY";

      console.log("==================================================================");
      console.log("  VITor Faculty Directory Size Measurement (--measure-only)       ");
      console.log(`  Source: ${modeLabel}`);
      console.log("  Mode: READ-ONLY (no Firestore writes)                           ");
      console.log(`  Single-doc safe limit: ${SAFE_DOC_BYTE_LIMIT} bytes (700 KB)      `);
      console.log("==================================================================");

      const offlineData = opts.inputPath
        ? loadBackupByCampus(opts.inputPath, campuses)
        : null;

      let totalFaculties = 0;
      let totalBytes = 0;

      for (const slug of campuses) {
        const result = offlineData
          ? measureFacultyRecords(slug, offlineData[slug])
          : await measureCampusDirectory(slug);

        totalFaculties += result.facultyCount;
        totalBytes += result.totalByteSize;

        console.log(`\nCampus: ${result.campusSlug}`);
        console.log(`  Faculty count:        ${result.facultyCount}`);
        console.log(`  Serialized bytes:     ${result.totalByteSize} B (${result.totalKB} KB)`);
        console.log(
          `  Fits single doc (<=700KB, <=${MAX_FACULTIES_PER_DOC}): ${result.fitsSingleDoc ? "YES" : "NO"}`
        );
        if (result.chunking) {
          console.log(`  Chunking strategy:    ${result.chunking.strategy}`);
          console.log(`  Estimated chunks:     ${result.chunking.chunkCount}`);
          console.log(
            `  Largest chunk size:   ${result.chunking.largestChunkBytes} B (${(
              result.chunking.largestChunkBytes / 1024
            ).toFixed(2)} KB)`
          );
        }
      }

      console.log("\n------------------------------------------------------------------");
      console.log(`Total faculties measured: ${totalFaculties}`);
      console.log(
        `Total serialized bytes:   ${totalBytes} B (${(totalBytes / 1024).toFixed(2)} KB)`
      );
      console.log("==================================================================");
    })().catch((err) => {
      console.error("\nMeasurement failed:", err?.message || err);
      process.exit(1);
    });
  } else if (safety.mode === "verify") {
    (async () => {
      let hasFailure = false;
      for (const slug of campuses) {
        const res = await verifyCampusDirectory(slug);
        console.log(JSON.stringify(res));
        if (!res.ok) hasFailure = true;
      }
      if (hasFailure) process.exit(1);
    })().catch((err) => {
      console.error("\nVerification failed:", err?.message || err);
      process.exit(1);
    });
  } else if (safety.mode === "reconcile") {
    const effectiveDryRun = !safety.allowWrites || Boolean(opts.dryRun);
    (async () => {
      let hasFailure = false;
      for (const slug of campuses) {
        const res = await reconcileCampusDirectory(slug, {
          dryRun: effectiveDryRun,
          forceTakeover: opts.forceTakeover,
        });
        console.log(JSON.stringify(res));
        if (!effectiveDryRun && res.remaining > 0) {
          console.warn(
            `Note: ${res.remaining} marker(s) remain for '${slug}' (e.g., created earlier than the forward cursor or deferred during concurrent update). Run --reconcile again to process them.`
          );
          hasFailure = true;
        } else if (res.failed > 0) {
          hasFailure = true;
        }
      }
      if (hasFailure) process.exit(1);
    })().catch((err) => {
      console.error("\nReconciliation failed:", err?.message || err);
      process.exit(1);
    });
  } else if (safety.mode === "repair") {
    const effectiveDryRun = !safety.allowWrites || Boolean(opts.dryRun);
    (async () => {
      let hasFailure = false;
      for (const slug of campuses) {
        const res = await repairCampusDirectory(slug, {
          dryRun: effectiveDryRun,
          forceTakeover: opts.forceTakeover,
        });
        console.log(JSON.stringify(res));
        if (!effectiveDryRun && res.remaining > 0) {
          console.warn(
            `Note: ${res.remaining} marker(s) remain for '${slug}' (e.g., created earlier than the forward cursor or deferred during concurrent update). Run --reconcile again to process them.`
          );
          hasFailure = true;
        } else if (res.failed > 0) {
          hasFailure = true;
        }
      }
      if (hasFailure) process.exit(1);
    })().catch((err) => {
      console.error("\nRepair failed:", err?.message || err);
      process.exit(1);
    });
  } else {
    const effectiveDryRun = !safety.allowWrites || Boolean(opts.dryRun);

    (async () => {
      for (const slug of campuses) {
        const res = await rebuildCampusDirectory(slug, {
          dryRun: effectiveDryRun,
          forceTakeover: opts.forceTakeover,
        });
        console.log(JSON.stringify(res));
      }
    })().catch((err) => {
      console.error("\nRebuild failed:", err?.message || err);
      process.exit(1);
    });
  }
}
