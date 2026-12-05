/**
 * Trusted Review API for VITor.
 * Endpoints:
 * - GET: Public list of visible (ACTIVE) reviews for a faculty member. No author identifiers.
 * - POST: Submit or update a review.
 * - PUT: Edit an existing review.
 * - DELETE: Delete (soft-delete) an existing review.
 */

import { authenticateRequest, verifyAppCheck, authorizeFacultyAccess } from "../../../lib/server/campus-auth.js";
import {
  validateReviewSubmissionPayload,
  isSafeDocumentId,
  ValidationError,
} from "../../../lib/server/validation.js";
import { ReviewsTransactionCoordinator } from "../../../lib/server/reviews-transaction.js";
import { listPublicReviews } from "../../../lib/server/public-reviews.js";
import { scheduleDirectorySync } from "../../../lib/server/faculty-directory.js";
import { extractIdempotencyKey, handleApiError, readJsonObject } from "../../../lib/server/http.js";
import { isValidCampus } from "../../../lib/campus.js";

export const maxDuration = 15;

export async function GET(req) {
  try {
    const url = new URL(req.url);
    const campusSlug = url.searchParams.get("campusSlug");
    const facultyId = url.searchParams.get("facultyId");
    const cursor = url.searchParams.get("cursor");
    const limit = url.searchParams.get("limit");

    if (!isValidCampus(campusSlug)) {
      throw new ValidationError("Valid 'campusSlug' is required.");
    }
    if (!isSafeDocumentId(facultyId)) {
      throw new ValidationError("Valid 'facultyId' is required.");
    }

    const result = await listPublicReviews(campusSlug, facultyId, { cursor, limit });
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function POST(req) {
  try {
    // 1. Authenticate ID token
    const decodedToken = await authenticateRequest(req);

    // 2. Verify App Check
    await verifyAppCheck(req);

    // 3. Parse and validate body
    const body = await readJsonObject(req);
    if (!body) {
      return Response.json({ error: "Invalid JSON body", code: "INVALID_BODY" }, { status: 400 });
    }

    const { campusSlug, facultyId, ratings, comment, expectedVersion } =
      validateReviewSubmissionPayload(body);

    // 4. Authorize campus and verify faculty existence
    await authorizeFacultyAccess({ decodedToken, campusSlug, facultyId });

    // 5. Execute atomic transaction
    const idempotencyKey = extractIdempotencyKey(req);
    const result = await ReviewsTransactionCoordinator.submitOrUpdateReview({
      campusSlug,
      facultyId,
      userId: decodedToken.uid,
      ratings,
      comment,
      expectedVersion,
      idempotencyKey,
    });

    if (!result?.noOp) {
      await scheduleDirectorySync(campusSlug, facultyId);
    }

    const statusCode = result.statusCode || (result.isNew ? 201 : 200);
    return Response.json(result, { status: statusCode });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PUT(req) {
  // Editing a review uses the same transactional pipeline with optimistic concurrency
  return POST(req);
}

export async function DELETE(req) {
  try {
    const decodedToken = await authenticateRequest(req);
    await verifyAppCheck(req);

    let campusSlug, facultyId;

    const body = await readJsonObject(req);
    if (body) {
      campusSlug = body.campusSlug;
      facultyId = body.facultyId;
    } else {
      const url = new URL(req.url);
      campusSlug = url.searchParams.get("campusSlug");
      facultyId = url.searchParams.get("facultyId");
    }

    if (!campusSlug || !facultyId) {
      return Response.json(
        { error: "campusSlug and facultyId are required.", code: "MISSING_PARAMETERS" },
        { status: 400 }
      );
    }

    await authorizeFacultyAccess({ decodedToken, campusSlug, facultyId });

    const idempotencyKey = extractIdempotencyKey(req);
    const result = await ReviewsTransactionCoordinator.deleteReview({
      campusSlug,
      facultyId,
      userId: decodedToken.uid,
      idempotencyKey,
    });

    if (!result?.noOp) {
      await scheduleDirectorySync(campusSlug, facultyId);
    }

    return Response.json(result, { status: 200 });
  } catch (err) {
    return handleApiError(err);
  }
}
