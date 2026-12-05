import test from "node:test";
import assert from "node:assert/strict";
import {
  adminApp,
  adminAuth,
  adminDb,
  getAdminApp,
  getAdminAuth,
  getAdminDb,
  initAdminApp,
  resolveAdminProjectId,
} from "../lib/firebase/admin.js";

test("Admin SDK Foundation - safe singleton initialization and exports", () => {
  assert.ok(adminApp, "adminApp should be initialized");
  assert.ok(adminAuth, "adminAuth should be initialized");
  assert.ok(adminDb, "adminDb should be initialized");

  // Singleton instance verification
  assert.equal(getAdminApp(), adminApp);
  assert.equal(getAdminAuth(), adminAuth);
  assert.equal(getAdminDb(), adminDb);

  // Calling initAdminApp again returns the existing singleton
  const secondCallApp = initAdminApp();
  assert.equal(secondCallApp.name, adminApp.name);
});

test("Admin SDK Foundation - correct server-side environment configuration", () => {
  assert.ok(adminApp.options.projectId, "projectId should be present");
});

test("Admin SDK Foundation - resolveAdminProjectId trims whitespace and rejects empty IDs", (t) => {
  const prevFirebaseProjectId = process.env.FIREBASE_PROJECT_ID;
  const prevPublicProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  t.after(() => {
    if (prevFirebaseProjectId === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = prevFirebaseProjectId;
    if (prevPublicProjectId === undefined) delete process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    else process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = prevPublicProjectId;
  });

  process.env.FIREBASE_PROJECT_ID = "vitor-d6eb2\n";
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "public-id";
  assert.equal(resolveAdminProjectId(), "vitor-d6eb2");

  delete process.env.FIREBASE_PROJECT_ID;
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "  vitor-preview \r\n";
  assert.equal(resolveAdminProjectId(), "vitor-preview");

  process.env.FIREBASE_PROJECT_ID = "   \n";
  assert.throws(() => resolveAdminProjectId(), /must not be empty/i);
});
