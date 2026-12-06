/**
 * Public Faculty Directory API for VITor.
 * GET /api/faculties?campusSlug=<slug>
 *
 * Returns the faculty list for one campus (public data, same content that the
 * Firestore rules already expose). Served from a short server-side TTL cache; see
 * lib/server/faculty-directory.js. No authentication, no user-specific data.
 */

import { isValidCampus } from "../../../lib/campus.js";
import { ValidationError } from "../../../lib/server/validation.js";
import {
  getCachedFaculties,
  FACULTY_DIRECTORY_REVALIDATE_SECONDS,
} from "../../../lib/server/faculty-directory.js";
import { handleApiError } from "../../../lib/server/http.js";

// Always evaluate per request; caching is handled explicitly (unstable_cache + CDN headers).
export const dynamic = "force-dynamic";

export async function GET(req) {
  try {
    const campusSlug = new URL(req.url).searchParams.get("campusSlug");
    if (!isValidCampus(campusSlug)) {
      throw new ValidationError("Valid 'campusSlug' is required.");
    }

    const faculties = await getCachedFaculties(campusSlug);
    return Response.json(
      { faculties },
      {
        headers: {
          "Cache-Control": `public, max-age=0, s-maxage=${FACULTY_DIRECTORY_REVALIDATE_SECONDS}`,
        },
      }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
