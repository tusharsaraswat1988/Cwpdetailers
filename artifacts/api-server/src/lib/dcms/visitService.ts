import {
  db,
  dcmsVisitsTable,
  dcmsSubscriptionsTable,
  dcmsPlansTable,
  dcmsSubscriptionLocationsTable,
  dcmsStaffAssignmentsTable,
  vehiclesTable,
  staffTable,
  customersTable,
  customerContractsTable,
  serviceAssignmentsTable,
  serviceExecutionsTable,
  type DcmsVisit,
} from "@workspace/db";
import { eq, and, desc, sql, gte, lte, inArray } from "drizzle-orm";
import { logDcmsActivity } from "./auditLog";
import { isWithinRadius, validateBasementGpsFallback } from "./geoFence";
import { visitGpsStatus, type VisitGpsStatus } from "./visitGpsStatus";
import { uploadWatermarkedVisitPhoto } from "./watermark";
import { validateCameraPhoto, sanitizeExifForStorage, ImageValidationError, type ExifPayload } from "./imageValidation";
import { emitNotificationEvent } from "./notificationEvents";
import { isSubscriptionPausedOnDate } from "./pauseService";
import { dayBoundsIST, todayStrInIST } from "./dateUtils";
import { isRenewalEligible } from "./missedVisitService";
import { logger } from "../logger";
import { traceVisitFailure, traceVisitStep } from "./visitCompleteTrace";
import {
  applyEntitlementDelta,
  planCarNotAvailable,
  planCompleteCleaning,
  PHOTO_TAG_CAR_NOT_AVAILABLE,
  type DcmsVisitStatus,
} from "./visitOutcomes";

export type CompleteVisitInput = {
  subscriptionId: number;
  staffId: number;
  staffName: string;
  visitType: "cleaning" | "wash";
  imageBase64: string;
  exif?: ExifPayload | null;
  latitude: number;
  longitude: number;
  accuracy?: number;
  performedBy: number;
  capturedAt?: string;
  ocrText?: string | null;
  ocrConfidence?: number | null;
  confirmedRegistration?: string | null;
  /** Walk-in entry without prior route assignment */
  walkIn?: boolean;
  gpsUnavailable?: boolean;
  gpsUnavailableReason?: string;
};

export type RecordCarNotAvailableInput = {
  subscriptionId: number;
  staffId: number;
  staffName: string;
  latitude: number;
  longitude: number;
  accuracy?: number;
  performedBy: number;
  walkIn?: boolean;
  imageBase64: string;
  exif?: ExifPayload | null;
  capturedAt?: string;
  gpsUnavailable?: boolean;
  gpsUnavailableReason?: string;
};

async function todaysCleaningVisits(subscriptionId: number, dateStr: string): Promise<DcmsVisit[]> {
  const { start, end } = dayBoundsIST(dateStr);
  return db
    .select()
    .from(dcmsVisitsTable)
    .where(and(
      eq(dcmsVisitsTable.subscriptionId, subscriptionId),
      eq(dcmsVisitsTable.visitType, "cleaning"),
      gte(dcmsVisitsTable.visitTime, start),
      lte(dcmsVisitsTable.visitTime, end),
    ))
    .orderBy(desc(dcmsVisitsTable.visitTime));
}

async function todaysWashVisits(subscriptionId: number, dateStr: string): Promise<DcmsVisit[]> {
  const { start, end } = dayBoundsIST(dateStr);
  return db
    .select()
    .from(dcmsVisitsTable)
    .where(and(
      eq(dcmsVisitsTable.subscriptionId, subscriptionId),
      eq(dcmsVisitsTable.visitType, "wash"),
      gte(dcmsVisitsTable.visitTime, start),
      lte(dcmsVisitsTable.visitTime, end),
    ))
    .orderBy(desc(dcmsVisitsTable.visitTime));
}

function isUniqueViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 5 && current; i++) {
    if (typeof current === "object" && current && "code" in current && (current as { code: string }).code === "23505") {
      return true;
    }
    current = typeof current === "object" && current && "cause" in current
      ? (current as { cause: unknown }).cause
      : null;
  }
  return false;
}

export async function completeVisit(
  input: CompleteVisitInput,
  opts?: { log?: typeof logger },
): Promise<{ visit: DcmsVisit; consumed: boolean; idempotent?: boolean }> {
  const log = opts?.log ?? logger;
  traceVisitStep(log, "request_received", {
    subscriptionId: input.subscriptionId,
    staffId: input.staffId,
    visitType: input.visitType,
    imageBytes: input.imageBase64?.length ?? 0,
    latitude: input.latitude,
    longitude: input.longitude,
    accuracy: input.accuracy,
  });

  if (!input.imageBase64) {
    traceVisitFailure(log, "input_validated", new Error("Photo required"));
  }
  traceVisitStep(log, "input_validated");

  let exifData: Record<string, unknown>;
  try {
    exifData = sanitizeExifForStorage(validateCameraPhoto(input.imageBase64, input.exif, {
      capturedAt: input.capturedAt,
    }));
    traceVisitStep(log, "image_validation_passed");
  } catch (e) {
    if (e instanceof ImageValidationError) traceVisitFailure(log, "image_validation_passed", e);
    traceVisitFailure(log, "image_validation_passed", new ImageValidationError("Invalid camera photo"));
  }

  let sub;
  try {
    [sub] = await db.select().from(dcmsSubscriptionsTable)
      .where(eq(dcmsSubscriptionsTable.id, input.subscriptionId)).limit(1);
    if (!sub) throw new Error("Subscription not found");
    if (sub.status !== "active") throw new Error("Subscription is not active");
    traceVisitStep(log, "subscription_loaded", { status: sub.status });
  } catch (e) {
    traceVisitFailure(log, "subscription_loaded", e);
  }

  const today = todayStrInIST();
  if (isSubscriptionPausedOnDate(sub, today)) {
    traceVisitFailure(log, "subscription_loaded", new Error("Subscription is paused — visits not allowed"));
  }

  let isAuthorized = false;

  if (input.walkIn) {
    isAuthorized = true;
  } else if (input.visitType === "wash") {
    // 1. Check if assigned in dcmsStaffAssignmentsTable (monthly cleaner doing wash)
    const [cleanerAssign] = await db.select({ id: dcmsStaffAssignmentsTable.id })
      .from(dcmsStaffAssignmentsTable)
      .where(and(
        eq(dcmsStaffAssignmentsTable.subscriptionId, input.subscriptionId),
        eq(dcmsStaffAssignmentsTable.staffId, input.staffId),
        eq(dcmsStaffAssignmentsTable.isActive, true),
      )).limit(1);
    if (cleanerAssign) {
      isAuthorized = true;
    } else {
      // 2. Check if assigned as wash staff in serviceExecutionsTable or serviceAssignmentsTable
      const [contract] = await db.select({ id: customerContractsTable.id })
        .from(customerContractsTable)
        .where(and(
          eq(customerContractsTable.sourceSystem, "dcms"),
          eq(customerContractsTable.sourceId, input.subscriptionId),
        )).limit(1);
      if (contract) {
        const [washExec] = await db.select({ id: serviceExecutionsTable.id })
          .from(serviceExecutionsTable)
          .where(and(
            eq(serviceExecutionsTable.contractId, contract.id),
            eq(serviceExecutionsTable.taskType, "car_wash"),
            eq(serviceExecutionsTable.assignedStaffId, input.staffId),
            sql`${serviceExecutionsTable.status} NOT IN ('cancelled', 'missed')`,
          )).limit(1);
        if (washExec) {
          isAuthorized = true;
        } else {
          const [washAssign] = await db.select({ id: serviceAssignmentsTable.id })
            .from(serviceAssignmentsTable)
            .where(and(
              eq(serviceAssignmentsTable.contractId, contract.id),
              eq(serviceAssignmentsTable.taskType, "car_wash"),
              eq(serviceAssignmentsTable.assignedStaffId, input.staffId),
              sql`${serviceAssignmentsTable.status} IN ('assigned', 'ready_for_execution')`,
            )).limit(1);
          if (washAssign) {
            isAuthorized = true;
          }
        }
      }
    }
    if (!isAuthorized) {
      traceVisitFailure(log, "assignment_verified", new Error("Staff not assigned to perform wash for this subscription"));
    }
  } else {
    // Regular daily cleaning visit
    const [cleanerAssign] = await db.select({ id: dcmsStaffAssignmentsTable.id })
      .from(dcmsStaffAssignmentsTable)
      .where(and(
        eq(dcmsStaffAssignmentsTable.subscriptionId, input.subscriptionId),
        eq(dcmsStaffAssignmentsTable.staffId, input.staffId),
        eq(dcmsStaffAssignmentsTable.isActive, true),
      )).limit(1);
    if (cleanerAssign) {
      isAuthorized = true;
    } else {
      // Check if substitute cleaner was assigned for today
      const [contract] = await db.select({ id: customerContractsTable.id })
        .from(customerContractsTable)
        .where(and(
          eq(customerContractsTable.sourceSystem, "dcms"),
          eq(customerContractsTable.sourceId, input.subscriptionId),
        )).limit(1);
      if (contract) {
        const [subExec] = await db.select({ id: serviceExecutionsTable.id })
          .from(serviceExecutionsTable)
          .where(and(
            eq(serviceExecutionsTable.contractId, contract.id),
            eq(serviceExecutionsTable.taskType, "daily_cleaning"),
            eq(serviceExecutionsTable.assignedStaffId, input.staffId),
            eq(serviceExecutionsTable.scheduledDate, today),
            sql`${serviceExecutionsTable.status} IN ('scheduled', 'started')`,
          )).limit(1);
        if (subExec) {
          isAuthorized = true;
        }
      }
    }
    if (!isAuthorized) {
      traceVisitFailure(log, "assignment_verified", new Error("Staff not assigned to this subscription"));
    }
  }
  traceVisitStep(log, "assignment_verified", { walkIn: Boolean(input.walkIn), visitType: input.visitType });

  const [vehicle] = await db.select().from(vehiclesTable)
    .where(eq(vehiclesTable.id, sub.vehicleId)).limit(1);

  const existingToday = input.visitType === "cleaning"
    ? await todaysCleaningVisits(input.subscriptionId, today)
    : [];
  const completePlan = input.visitType === "cleaning"
    ? planCompleteCleaning(existingToday)
    : null;
  if (completePlan?.action === "return") {
    const existing = existingToday.find(v => v.id === completePlan.visitId);
    if (existing) {
      traceVisitStep(log, "response_ready", { visitId: existing.id, idempotent: true });
      return { visit: existing, consumed: false, idempotent: true };
    }
  }
  if (completePlan?.action === "reject") {
    traceVisitFailure(log, "assignment_verified", new Error(completePlan.error));
  }

  if (input.visitType === "wash") {
    const existingWashes = await todaysWashVisits(input.subscriptionId, today);
    const completedWash = existingWashes.find(w => w.status === "completed");
    if (completedWash) {
      traceVisitStep(log, "response_ready", { visitId: completedWash.id, idempotent: true });
      return { visit: completedWash, consumed: false, idempotent: true };
    }
  }

  const now = new Date();
  const visitDateStr = today;

  const [location] = await db.select().from(dcmsSubscriptionLocationsTable)
    .where(eq(dcmsSubscriptionLocationsTable.subscriptionId, input.subscriptionId)).limit(1);

  const isBasement = Boolean(sub.societyId || sub.parkingBay);
  const basementCheck = validateBasementGpsFallback({
    staffLat: input.latitude,
    staffLng: input.longitude,
    isBasement,
    gpsUnavailable: input.gpsUnavailable,
    gpsUnavailableReason: input.gpsUnavailableReason,
    hasPhoto: Boolean(input.imageBase64),
  });

  if (!basementCheck.allowed) {
    traceVisitFailure(log, "geofence_passed", new Error(basementCheck.error || "GPS coordinates required"));
  }

  if (basementCheck.requiresAudit) {
    exifData = {
      ...exifData,
      requiresAudit: true,
      auditReason: input.gpsUnavailableReason ?? "underground_basement_no_signal",
    };
  }

  if (location && !isWithinRadius(
    input.latitude, input.longitude,
    location.latitude, location.longitude,
    location.radiusMeters,
    {
      isBasement,
      accuracy: input.accuracy,
      gpsUnavailable: input.gpsUnavailable,
      gpsUnavailableReason: input.gpsUnavailableReason,
    },
  )) {
    traceVisitStep(log, "geofence_passed", { withinRadius: false });
    const [rejected] = await db.insert(dcmsVisitsTable).values({
      subscriptionId: input.subscriptionId,
      vehicleId: sub.vehicleId,
      staffId: input.staffId,
      visitType: input.visitType,
      status: "rejected",
      latitude: input.latitude,
      longitude: input.longitude,
      accuracy: input.accuracy ?? null,
      rejectionReason: "Outside Service Area",
      visitDate: visitDateStr,
      exifJson: exifData,
      ocrText: input.ocrText ?? null,
      ocrConfidence: input.ocrConfidence ?? null,
      confirmedRegistration: input.confirmedRegistration ?? null,
    }).returning();

    await logDcmsActivity({
      subscriptionId: input.subscriptionId,
      action: "visit_rejected",
      entityType: "visit",
      entityId: rejected!.id,
      performedBy: input.performedBy,
      metadata: { reason: "Outside Service Area", latitude: input.latitude, longitude: input.longitude },
    });

    await emitNotificationEvent({
      eventType: "visit_rejected",
      entityType: "visit",
      entityId: rejected!.id,
      payload: {
        visitId: rejected!.id,
        subscriptionId: input.subscriptionId,
        staffId: input.staffId,
        customerId: sub.customerId,
        vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
        reason: "Outside Service Area",
      },
    });

    await emitNotificationEvent({
      eventType: "fraud_alert",
      entityType: "visit",
      entityId: rejected!.id,
      payload: {
        visitId: rejected!.id,
        staffId: input.staffId,
        message: `GPS outside service area — ${vehicle?.registrationNumber ?? "vehicle"} visit rejected.`,
      },
    });

    traceVisitFailure(log, "geofence_passed", new Error("Outside Service Area"));
  }
  traceVisitStep(log, "geofence_passed", { withinRadius: true });

  if (input.visitType === "cleaning" && sub.remainingCleanings <= 0) {
    traceVisitFailure(log, "quota_verified", new Error("No remaining cleanings"));
  }
  if (input.visitType === "wash" && sub.remainingWashes <= 0) {
    traceVisitFailure(log, "quota_verified", new Error("No remaining washes"));
  }
  traceVisitStep(log, "quota_verified");

  let photoUrl: string;
  try {
    traceVisitStep(log, "cloudinary_upload_started");
    photoUrl = await uploadWatermarkedVisitPhoto({
      imageBase64: input.imageBase64,
      dateTime: now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
      vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
      latitude: input.latitude,
      longitude: input.longitude,
      staffName: input.staffName,
    });
    traceVisitStep(log, "cloudinary_upload_passed", { photoUrl });
  } catch (e) {
    traceVisitFailure(log, "cloudinary_upload_started", e);
  }

  try {
    traceVisitStep(log, "db_transaction_started");
    const recoverVisitId = completePlan?.action === "update" ? completePlan.visitId : null;
    const result = await db.transaction(async (tx) => {
      let visit: DcmsVisit | undefined;
      if (recoverVisitId != null) {
        const [updated] = await tx.update(dcmsVisitsTable)
          .set({
            photoUrl,
            visitTime: now,
            status: "completed",
            latitude: input.latitude,
            longitude: input.longitude,
            accuracy: input.accuracy ?? null,
            exifJson: exifData,
            ocrText: input.ocrText ?? null,
            ocrConfidence: input.ocrConfidence ?? null,
            confirmedRegistration: input.confirmedRegistration ?? null,
            rejectionReason: null,
          })
          .where(and(
            eq(dcmsVisitsTable.id, recoverVisitId),
            eq(dcmsVisitsTable.status, "car_not_available"),
          ))
          .returning();
        visit = updated;
        if (!visit) {
          const [current] = await tx.select().from(dcmsVisitsTable)
            .where(eq(dcmsVisitsTable.id, recoverVisitId)).limit(1);
          if (current?.status === "completed") {
            return { visit: current, consumed: false, idempotent: true as const };
          }
          throw new Error("Visit already completed today");
        }
      } else {
        const [inserted] = await tx.insert(dcmsVisitsTable).values({
          subscriptionId: input.subscriptionId,
          vehicleId: sub.vehicleId,
          staffId: input.staffId,
          visitType: input.visitType,
          photoUrl,
          visitTime: now,
          visitDate: visitDateStr,
          status: "completed",
          latitude: input.latitude,
          longitude: input.longitude,
          accuracy: input.accuracy ?? null,
          exifJson: exifData,
          ocrText: input.ocrText ?? null,
          ocrConfidence: input.ocrConfidence ?? null,
          confirmedRegistration: input.confirmedRegistration ?? null,
        }).returning();
        visit = inserted;
      }

      const updates: Partial<typeof sub> = { updatedAt: now };
      const delta = applyEntitlementDelta(sub, input.visitType, "completed");
      updates.usedCleanings = delta.usedCleanings;
      updates.remainingCleanings = delta.remainingCleanings;
      updates.usedWashes = delta.usedWashes;
      updates.remainingWashes = delta.remainingWashes;

      if (updates.remainingCleanings === 0 && updates.remainingWashes === 0) {
        updates.status = "completed";
      }

      const [consumedSub] = await tx.update(dcmsSubscriptionsTable)
        .set({ ...updates, version: sub.version + 1 })
        .where(and(
          eq(dcmsSubscriptionsTable.id, input.subscriptionId),
          eq(dcmsSubscriptionsTable.version, sub.version),
          input.visitType === "cleaning"
            ? sql`${dcmsSubscriptionsTable.remainingCleanings} > 0`
            : sql`${dcmsSubscriptionsTable.remainingWashes} > 0`,
        ))
        .returning({ id: dcmsSubscriptionsTable.id });
      if (!consumedSub) {
        throw new Error("Visit already completed today");
      }

      if (input.visitType === "wash") {
        const [contract] = await tx.select({ id: customerContractsTable.id })
          .from(customerContractsTable)
          .where(and(
            eq(customerContractsTable.sourceSystem, "dcms"),
            eq(customerContractsTable.sourceId, input.subscriptionId),
          )).limit(1);
        if (contract) {
          await tx.update(serviceExecutionsTable)
            .set({
              status: "completed",
              completedAt: now,
              updatedAt: now,
            })
            .where(and(
              eq(serviceExecutionsTable.contractId, contract.id),
              eq(serviceExecutionsTable.taskType, "car_wash"),
              sql`${serviceExecutionsTable.status} IN ('scheduled', 'started')`,
            ));
        }
      }

      const updatedRemainingCleanings = updates.remainingCleanings ?? sub.remainingCleanings;
      const updatedRemainingWashes = updates.remainingWashes ?? sub.remainingWashes;

      if (recoverVisitId != null) {
        await logDcmsActivity({
          subscriptionId: input.subscriptionId,
          action: "visit_recovered_from_car_not_available",
          entityType: "visit",
          entityId: visit!.id,
          performedBy: input.performedBy,
          metadata: { visitType: input.visitType },
        });
      }

      await logDcmsActivity({
        subscriptionId: input.subscriptionId,
        action: input.visitType === "wash" ? "wash_consumed" : "cleaning_consumed",
        entityType: "visit",
        entityId: visit!.id,
        performedBy: input.performedBy,
        metadata: { visitType: input.visitType },
      });

      await logDcmsActivity({
        subscriptionId: input.subscriptionId,
        action: "visit_uploaded",
        entityType: "visit",
        entityId: visit!.id,
        performedBy: input.performedBy,
      });

      await emitNotificationEvent({
        eventType: "visit_completed",
        entityType: "visit",
        entityId: visit!.id,
        payload: {
          visitId: visit!.id,
          subscriptionId: input.subscriptionId,
          visitType: input.visitType,
          staffId: input.staffId,
          customerId: sub.customerId,
          vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
          remainingWashes: updatedRemainingWashes,
        },
      });

      if (
        isRenewalEligible({
          remainingCleanings: updatedRemainingCleanings,
          remainingWashes: updatedRemainingWashes,
          status: updates.status ?? sub.status,
        })
      ) {
        await emitNotificationEvent({
          eventType: "renewal_eligible",
          entityType: "subscription",
          entityId: input.subscriptionId,
          payload: {
            subscriptionId: input.subscriptionId,
            customerId: sub.customerId,
            vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
          },
        });
        await emitNotificationEvent({
          eventType: "renewal_opportunity",
          entityType: "subscription",
          entityId: input.subscriptionId,
          payload: {
            subscriptionId: input.subscriptionId,
            customerId: sub.customerId,
            vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
          },
        });
      }

      return { visit: visit!, consumed: true, idempotent: false as const };
    });
    traceVisitStep(log, "db_insert_passed", { visitId: result.visit.id, recovered: recoverVisitId != null });
    traceVisitStep(log, "response_ready", { visitId: result.visit.id });

    // Non-blocking dispatch to customer notification channel
    const { notifyVisitCompleted } = await import("../notifications/dispatcher");
    notifyVisitCompleted({
      customerId: sub.customerId,
      vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
      visitType: input.visitType,
      visitId: result.visit.id,
      companyId: sub.companyId,
    }).catch(err => log.error({ err }, "Failed to dispatch visit completed notification"));

    if (basementCheck.requiresAudit && result.visit) {
      const { createOperationalException } = await import("./exceptionService");
      createOperationalException({
        subscriptionId: input.subscriptionId,
        visitId: result.visit.id,
        societyId: sub.societyId,
        cityId: sub.cityId,
        staffId: input.staffId,
        exceptionType: "basement_gps_audit",
        reason: `Basement GPS fallback: ${input.gpsUnavailableReason ?? "underground_basement_no_signal"}`,
        notes: `Latitude: ${input.latitude}, Longitude: ${input.longitude}`,
        evidencePhotoUrl: photoUrl,
        reportedBy: input.performedBy,
        companyId: sub.companyId,
        branchId: sub.branchId,
      }).catch(err => log.warn({ err }, "Failed to create basement GPS audit exception"));
    }

    return result;
  } catch (e) {
    if (isUniqueViolation(e) && input.visitType === "cleaning") {
      const again = await todaysCleaningVisits(input.subscriptionId, today);
      const completed = again.find(v => v.status === "completed");
      if (completed) {
        traceVisitStep(log, "response_ready", { visitId: completed.id, idempotent: true });
        return { visit: completed, consumed: false, idempotent: true };
      }
    }
    traceVisitFailure(log, "db_transaction_started", e);
  }
}

export async function recordCarNotAvailable(
  input: RecordCarNotAvailableInput,
  opts?: { log?: typeof logger },
): Promise<{ visit: DcmsVisit; consumed: false; attendance: "present"; idempotent?: boolean }> {
  const log = opts?.log ?? logger;
  traceVisitStep(log, "request_received", {
    subscriptionId: input.subscriptionId,
    staffId: input.staffId,
    outcome: "car_not_available",
    imageBytes: input.imageBase64?.length ?? 0,
    latitude: input.latitude,
    longitude: input.longitude,
    accuracy: input.accuracy,
  });

  if (input.latitude == null || input.longitude == null) {
    traceVisitFailure(log, "input_validated", new Error("Location required"));
  }
  if (!input.imageBase64) {
    traceVisitFailure(log, "input_validated", new Error("Site photo required — car not available proof"));
  }

  let exifData: Record<string, unknown>;
  try {
    exifData = {
      ...sanitizeExifForStorage(validateCameraPhoto(input.imageBase64, input.exif, {
        capturedAt: input.capturedAt,
      })),
      photoTag: PHOTO_TAG_CAR_NOT_AVAILABLE,
      outcome: PHOTO_TAG_CAR_NOT_AVAILABLE,
    };
    traceVisitStep(log, "image_validation_passed");
  } catch (e) {
    if (e instanceof ImageValidationError) traceVisitFailure(log, "image_validation_passed", e);
    traceVisitFailure(log, "image_validation_passed", new ImageValidationError("Invalid camera photo"));
  }
  traceVisitStep(log, "input_validated");

  let sub;
  try {
    [sub] = await db.select().from(dcmsSubscriptionsTable)
      .where(eq(dcmsSubscriptionsTable.id, input.subscriptionId)).limit(1);
    if (!sub) throw new Error("Subscription not found");
    if (sub.status !== "active") throw new Error("Subscription is not active");
    traceVisitStep(log, "subscription_loaded", { status: sub.status });
  } catch (e) {
    traceVisitFailure(log, "subscription_loaded", e);
  }

  const today = todayStrInIST();
  if (isSubscriptionPausedOnDate(sub, today)) {
    traceVisitFailure(log, "subscription_loaded", new Error("Subscription is paused — visits not allowed"));
  }

  let isAuthorized = false;

  if (input.walkIn) {
    isAuthorized = true;
  } else if (input.visitType === "wash") {
    // 1. Check if assigned in dcmsStaffAssignmentsTable (monthly cleaner doing wash)
    const [cleanerAssign] = await db.select({ id: dcmsStaffAssignmentsTable.id })
      .from(dcmsStaffAssignmentsTable)
      .where(and(
        eq(dcmsStaffAssignmentsTable.subscriptionId, input.subscriptionId),
        eq(dcmsStaffAssignmentsTable.staffId, input.staffId),
        eq(dcmsStaffAssignmentsTable.isActive, true),
      )).limit(1);
    if (cleanerAssign) {
      isAuthorized = true;
    } else {
      // 2. Check if assigned as wash staff in serviceExecutionsTable or serviceAssignmentsTable
      const [contract] = await db.select({ id: customerContractsTable.id })
        .from(customerContractsTable)
        .where(and(
          eq(customerContractsTable.sourceSystem, "dcms"),
          eq(customerContractsTable.sourceId, input.subscriptionId),
        )).limit(1);
      if (contract) {
        const [washExec] = await db.select({ id: serviceExecutionsTable.id })
          .from(serviceExecutionsTable)
          .where(and(
            eq(serviceExecutionsTable.contractId, contract.id),
            eq(serviceExecutionsTable.taskType, "car_wash"),
            eq(serviceExecutionsTable.assignedStaffId, input.staffId),
            sql`${serviceExecutionsTable.status} NOT IN ('cancelled', 'missed')`,
          )).limit(1);
        if (washExec) {
          isAuthorized = true;
        } else {
          const [washAssign] = await db.select({ id: serviceAssignmentsTable.id })
            .from(serviceAssignmentsTable)
            .where(and(
              eq(serviceAssignmentsTable.contractId, contract.id),
              eq(serviceAssignmentsTable.taskType, "car_wash"),
              eq(serviceAssignmentsTable.assignedStaffId, input.staffId),
              sql`${serviceAssignmentsTable.status} IN ('assigned', 'ready_for_execution')`,
            )).limit(1);
          if (washAssign) {
            isAuthorized = true;
          }
        }
      }
    }
    if (!isAuthorized) {
      traceVisitFailure(log, "assignment_verified", new Error("Staff not assigned to perform wash for this subscription"));
    }
  } else {
    // Regular daily cleaning visit
    const [cleanerAssign] = await db.select({ id: dcmsStaffAssignmentsTable.id })
      .from(dcmsStaffAssignmentsTable)
      .where(and(
        eq(dcmsStaffAssignmentsTable.subscriptionId, input.subscriptionId),
        eq(dcmsStaffAssignmentsTable.staffId, input.staffId),
        eq(dcmsStaffAssignmentsTable.isActive, true),
      )).limit(1);
    if (cleanerAssign) {
      isAuthorized = true;
    } else {
      // Check if substitute cleaner was assigned for today
      const [contract] = await db.select({ id: customerContractsTable.id })
        .from(customerContractsTable)
        .where(and(
          eq(customerContractsTable.sourceSystem, "dcms"),
          eq(customerContractsTable.sourceId, input.subscriptionId),
        )).limit(1);
      if (contract) {
        const [subExec] = await db.select({ id: serviceExecutionsTable.id })
          .from(serviceExecutionsTable)
          .where(and(
            eq(serviceExecutionsTable.contractId, contract.id),
            eq(serviceExecutionsTable.taskType, "daily_cleaning"),
            eq(serviceExecutionsTable.assignedStaffId, input.staffId),
            eq(serviceExecutionsTable.scheduledDate, today),
            sql`${serviceExecutionsTable.status} IN ('scheduled', 'started')`,
          )).limit(1);
        if (subExec) {
          isAuthorized = true;
        }
      }
    }
    if (!isAuthorized) {
      traceVisitFailure(log, "assignment_verified", new Error("Staff not assigned to this subscription"));
    }
  }
  traceVisitStep(log, "assignment_verified", { walkIn: Boolean(input.walkIn), visitType: input.visitType });

  const existing = await todaysCleaningVisits(input.subscriptionId, today);
  const plan = planCarNotAvailable(existing);
  if (plan.action === "reject") {
    traceVisitFailure(log, "assignment_verified", new Error(plan.error));
  }
  const existingCna = plan.action === "return"
    ? existing.find(v => v.id === plan.visitId)
    : undefined;
  if (existingCna?.photoUrl) {
    traceVisitStep(log, "response_ready", { visitId: existingCna.id, idempotent: true });
    return { visit: existingCna, consumed: false, attendance: "present", idempotent: true };
  }

  const [vehicle] = await db.select().from(vehiclesTable)
    .where(eq(vehiclesTable.id, sub.vehicleId)).limit(1);

  const now = new Date();
  const [location] = await db.select().from(dcmsSubscriptionLocationsTable)
    .where(eq(dcmsSubscriptionLocationsTable.subscriptionId, input.subscriptionId)).limit(1);

  const isBasement = Boolean(sub.societyId || sub.parkingBay);
  const basementCheck = validateBasementGpsFallback({
    staffLat: input.latitude,
    staffLng: input.longitude,
    isBasement,
    gpsUnavailable: input.gpsUnavailable,
    gpsUnavailableReason: input.gpsUnavailableReason,
    hasPhoto: Boolean(input.imageBase64),
  });

  if (!basementCheck.allowed) {
    traceVisitFailure(log, "geofence_passed", new Error(basementCheck.error || "GPS coordinates required"));
  }

  if (basementCheck.requiresAudit) {
    exifData = {
      ...exifData,
      requiresAudit: true,
      auditReason: input.gpsUnavailableReason ?? "underground_basement_no_signal",
    };
  }

  if (location && !isWithinRadius(
    input.latitude, input.longitude,
    location.latitude, location.longitude,
    location.radiusMeters,
    {
      isBasement,
      accuracy: input.accuracy,
      gpsUnavailable: input.gpsUnavailable,
      gpsUnavailableReason: input.gpsUnavailableReason,
    },
  )) {
    traceVisitStep(log, "geofence_passed", { withinRadius: false });
    const [rejected] = await db.insert(dcmsVisitsTable).values({
      subscriptionId: input.subscriptionId,
      vehicleId: sub.vehicleId,
      staffId: input.staffId,
      visitType: "cleaning",
      status: "rejected",
      photoUrl: null,
      latitude: input.latitude,
      longitude: input.longitude,
      accuracy: input.accuracy ?? null,
      rejectionReason: "Outside Service Area",
      visitDate: today,
      exifJson: exifData,
    }).returning();

    await logDcmsActivity({
      subscriptionId: input.subscriptionId,
      action: "visit_rejected",
      entityType: "visit",
      entityId: rejected!.id,
      performedBy: input.performedBy,
      metadata: { reason: "Outside Service Area", outcome: "car_not_available" },
    });

    await emitNotificationEvent({
      eventType: "visit_rejected",
      entityType: "visit",
      entityId: rejected!.id,
      payload: {
        visitId: rejected!.id,
        subscriptionId: input.subscriptionId,
        staffId: input.staffId,
        customerId: sub.customerId,
        vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
        reason: "Outside Service Area",
      },
    });

    traceVisitFailure(log, "geofence_passed", new Error("Outside Service Area"));
  }
  traceVisitStep(log, "geofence_passed", { withinRadius: true });

  let photoUrl: string;
  try {
    traceVisitStep(log, "cloudinary_upload_started");
    photoUrl = await uploadWatermarkedVisitPhoto({
      imageBase64: input.imageBase64,
      dateTime: now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
      vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
      latitude: input.latitude,
      longitude: input.longitude,
      staffName: input.staffName,
      outcomeLabel: "CAR NOT AVAILABLE",
      tags: [PHOTO_TAG_CAR_NOT_AVAILABLE, "dcms-visit"],
    });
    traceVisitStep(log, "cloudinary_upload_passed", { photoUrl, photoTag: PHOTO_TAG_CAR_NOT_AVAILABLE });
  } catch (e) {
    traceVisitFailure(log, "cloudinary_upload_started", e);
  }

  try {
    traceVisitStep(log, "db_transaction_started");
    const result = await db.transaction(async (tx) => {
      if (existingCna) {
        const [updated] = await tx.update(dcmsVisitsTable)
          .set({
            photoUrl,
            latitude: input.latitude,
            longitude: input.longitude,
            accuracy: input.accuracy ?? null,
            exifJson: exifData,
          })
          .where(and(
            eq(dcmsVisitsTable.id, existingCna.id),
            eq(dcmsVisitsTable.status, "car_not_available"),
          ))
          .returning();
        return { visit: updated ?? existingCna, consumed: false as const, attendance: "present" as const };
      }

      const [visit] = await tx.insert(dcmsVisitsTable).values({
        subscriptionId: input.subscriptionId,
        vehicleId: sub.vehicleId,
        staffId: input.staffId,
        visitType: "cleaning",
        photoUrl,
        visitTime: now,
        visitDate: today,
        status: "car_not_available",
        latitude: input.latitude,
        longitude: input.longitude,
        accuracy: input.accuracy ?? null,
        exifJson: exifData,
      }).returning();

      await logDcmsActivity({
        subscriptionId: input.subscriptionId,
        action: "visit_car_not_available",
        entityType: "visit",
        entityId: visit!.id,
        performedBy: input.performedBy,
        metadata: {
          remainingCleanings: sub.remainingCleanings,
          remainingWashes: sub.remainingWashes,
          photoTag: PHOTO_TAG_CAR_NOT_AVAILABLE,
        },
      });

      return { visit: visit!, consumed: false as const, attendance: "present" as const };
    });
    traceVisitStep(log, "db_insert_passed", { visitId: result.visit.id, outcome: "car_not_available" });
    traceVisitStep(log, "response_ready", { visitId: result.visit.id });

    // Non-blocking dispatch to customer & admin notification channels
    const { notifyCarNotAvailable } = await import("../notifications/dispatcher");
    notifyCarNotAvailable({
      customerId: sub.customerId,
      staffName: input.staffName,
      vehicleNumber: vehicle?.registrationNumber ?? "UNKNOWN",
      subscriptionId: input.subscriptionId,
      visitId: result.visit.id,
      companyId: sub.companyId,
    }).catch(err => log.error({ err }, "Failed to dispatch car not available notification"));

    if (result.visit) {
      const { createOperationalException } = await import("./exceptionService");
      createOperationalException({
        subscriptionId: input.subscriptionId,
        visitId: result.visit.id,
        societyId: sub.societyId,
        cityId: sub.cityId,
        staffId: input.staffId,
        exceptionType: "car_not_available",
        reason: "Vehicle not available in designated parking bay",
        evidencePhotoUrl: photoUrl,
        reportedBy: input.performedBy,
        companyId: sub.companyId,
        branchId: sub.branchId,
      }).catch(err => log.warn({ err }, "Failed to create car_not_available operational exception"));
    }

    return result;
  } catch (e) {
    if (isUniqueViolation(e)) {
      const again = await todaysCleaningVisits(input.subscriptionId, today);
      const cna = again.find(v => v.status === "car_not_available");
      if (cna) {
        traceVisitStep(log, "response_ready", { visitId: cna.id, idempotent: true });
        return { visit: cna, consumed: false, attendance: "present", idempotent: true };
      }
      const completed = again.find(v => v.status === "completed");
      if (completed) {
        traceVisitFailure(log, "db_transaction_started", new Error("Cleaning already completed today"));
      }
    }
    traceVisitFailure(log, "db_transaction_started", e);
  }
}

export async function listVisits(filters?: {
  subscriptionId?: number;
  staffId?: number;
  status?: DcmsVisitStatus;
  statuses?: DcmsVisitStatus[];
  month?: number;
  year?: number;
  vehicleId?: number;
  customerId?: number;
  from?: string;
  to?: string;
  limit?: number;
}) {
  const conditions = [];
  if (filters?.subscriptionId) conditions.push(eq(dcmsVisitsTable.subscriptionId, filters.subscriptionId));
  if (filters?.staffId) conditions.push(eq(dcmsVisitsTable.staffId, filters.staffId));
  if (filters?.statuses?.length) {
    conditions.push(inArray(dcmsVisitsTable.status, filters.statuses));
  } else if (filters?.status) {
    conditions.push(eq(dcmsVisitsTable.status, filters.status));
  }
  if (filters?.vehicleId) conditions.push(eq(dcmsVisitsTable.vehicleId, filters.vehicleId));
  if (filters?.customerId) conditions.push(eq(dcmsSubscriptionsTable.customerId, filters.customerId));
  if (filters?.from) {
    conditions.push(gte(dcmsVisitsTable.visitTime, dayBoundsIST(filters.from).start));
  }
  if (filters?.to) {
    conditions.push(lte(dcmsVisitsTable.visitTime, dayBoundsIST(filters.to).end));
  }
  if (filters?.month && filters?.year) {
    const start = new Date(filters.year, filters.month - 1, 1);
    const end = new Date(filters.year, filters.month, 0, 23, 59, 59);
    conditions.push(gte(dcmsVisitsTable.visitTime, start));
    conditions.push(lte(dcmsVisitsTable.visitTime, end));
  }

  return db
    .select({
      visit: dcmsVisitsTable,
      staffName: staffTable.name,
      vehicleNumber: vehiclesTable.registrationNumber,
      customerName: customersTable.name,
      customerId: customersTable.id,
      planName: dcmsPlansTable.name,
    })
    .from(dcmsVisitsTable)
    .innerJoin(staffTable, eq(dcmsVisitsTable.staffId, staffTable.id))
    .innerJoin(vehiclesTable, eq(dcmsVisitsTable.vehicleId, vehiclesTable.id))
    .innerJoin(dcmsSubscriptionsTable, eq(dcmsVisitsTable.subscriptionId, dcmsSubscriptionsTable.id))
    .innerJoin(customersTable, eq(dcmsSubscriptionsTable.customerId, customersTable.id))
    .innerJoin(dcmsPlansTable, eq(dcmsSubscriptionsTable.planId, dcmsPlansTable.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(dcmsVisitsTable.visitTime))
    .limit(filters?.limit ?? 200);
}

export async function getVisitById(id: number) {
  const result = await db
    .select({
      visit: dcmsVisitsTable,
      staffName: staffTable.name,
      vehicleNumber: vehiclesTable.registrationNumber,
    })
    .from(dcmsVisitsTable)
    .innerJoin(staffTable, eq(dcmsVisitsTable.staffId, staffTable.id))
    .innerJoin(vehiclesTable, eq(dcmsVisitsTable.vehicleId, vehiclesTable.id))
    .where(eq(dcmsVisitsTable.id, id))
    .limit(1);
  return result[0] ?? null;
}

export async function listWashHistory(filters?: {
  subscriptionId?: number;
  customerId?: number;
  vehicleId?: number;
  month?: number;
  year?: number;
  limit?: number;
}) {
  return listVisits({ ...filters, status: "completed", limit: filters?.limit ?? 200 }).then(rows =>
    rows.filter(r => r.visit.visitType === "wash"),
  );
}

/** Alias for wash-specific query at DB level. */
export async function listWashes(filters?: Parameters<typeof listVisits>[0]) {
  const conditions = [];
  if (filters?.subscriptionId) conditions.push(eq(dcmsVisitsTable.subscriptionId, filters.subscriptionId));
  if (filters?.staffId) conditions.push(eq(dcmsVisitsTable.staffId, filters.staffId));
  if (filters?.vehicleId) conditions.push(eq(dcmsVisitsTable.vehicleId, filters.vehicleId));
  conditions.push(eq(dcmsVisitsTable.visitType, "wash"));
  conditions.push(eq(dcmsVisitsTable.status, "completed"));

  if (filters?.month && filters?.year) {
    const start = new Date(filters.year, filters.month - 1, 1);
    const end = new Date(filters.year, filters.month, 0, 23, 59, 59);
    conditions.push(gte(dcmsVisitsTable.visitTime, start));
    conditions.push(lte(dcmsVisitsTable.visitTime, end));
  }

  return db
    .select({
      visit: dcmsVisitsTable,
      staffName: staffTable.name,
      vehicleNumber: vehiclesTable.registrationNumber,
      customerName: customersTable.name,
      subscriptionId: dcmsVisitsTable.subscriptionId,
    })
    .from(dcmsVisitsTable)
    .innerJoin(staffTable, eq(dcmsVisitsTable.staffId, staffTable.id))
    .innerJoin(vehiclesTable, eq(dcmsVisitsTable.vehicleId, vehiclesTable.id))
    .innerJoin(dcmsSubscriptionsTable, eq(dcmsVisitsTable.subscriptionId, dcmsSubscriptionsTable.id))
    .innerJoin(customersTable, eq(dcmsSubscriptionsTable.customerId, customersTable.id))
    .where(and(...conditions))
    .orderBy(desc(dcmsVisitsTable.visitTime))
    .limit(filters?.limit ?? 200);
}

export type ServiceHistoryVisitCell = {
  gpsStatus: VisitGpsStatus;
  visitId: number;
  time: string;
  staffName: string;
  photoUrl?: string | null;
  status: string;
  rejectionReason?: string | null;
};

export type ServiceHistoryRow = {
  vehicleId: number;
  vehicleNumber: string;
  customerId: number;
  customerName: string;
  subscriptionId: number;
  planName: string;
  cleaning?: ServiceHistoryVisitCell;
  wash?: ServiceHistoryVisitCell;
};

export type ServiceHistoryDay = {
  date: string;
  rows: ServiceHistoryRow[];
};

function visitDateKey(visit: DcmsVisit): string {
  if (visit.visitDate) return visit.visitDate;
  return new Date(visit.visitTime).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}

function toVisitCell(
  visit: DcmsVisit,
  staffName: string,
): ServiceHistoryVisitCell {
  return {
    visitId: visit.id,
    gpsStatus: visitGpsStatus(visit),
    time: visit.visitTime instanceof Date ? visit.visitTime.toISOString() : String(visit.visitTime),
    staffName,
    photoUrl: visit.photoUrl,
    status: visit.status,
    rejectionReason: visit.rejectionReason,
  };
}

function assignVisitCell(
  row: ServiceHistoryRow,
  visit: DcmsVisit,
  staffName: string,
) {
  const cell = toVisitCell(visit, staffName);
  if (visit.visitType === "cleaning") {
    if (!row.cleaning || new Date(cell.time) > new Date(row.cleaning.time)) {
      row.cleaning = cell;
    }
    return;
  }
  if (visit.visitType === "wash") {
    if (!row.wash || new Date(cell.time) > new Date(row.wash.time)) {
      row.wash = cell;
    }
  }
}

/** Group cleaning + wash visits by calendar day and vehicle for admin service history. */
export async function listServiceHistory(filters?: {
  customerId?: number;
  vehicleId?: number;
  subscriptionId?: number;
  staffId?: number;
  status?: DcmsVisitStatus;
  statuses?: DcmsVisitStatus[];
  from?: string;
  to?: string;
  limit?: number;
}): Promise<ServiceHistoryDay[]> {
  const visits = await listVisits({
    ...filters,
    limit: Math.min(filters?.limit ?? 500, 1000),
  });

  const dayMap = new Map<string, Map<string, ServiceHistoryRow>>();

  for (const row of visits) {
    const dateKey = visitDateKey(row.visit);
    const rowKey = `${row.visit.vehicleId}:${row.visit.subscriptionId}`;
    if (!dayMap.has(dateKey)) dayMap.set(dateKey, new Map());
    const vehicleMap = dayMap.get(dateKey)!;

    if (!vehicleMap.has(rowKey)) {
      vehicleMap.set(rowKey, {
        vehicleId: row.visit.vehicleId,
        vehicleNumber: row.vehicleNumber,
        customerId: row.customerId,
        customerName: row.customerName,
        subscriptionId: row.visit.subscriptionId,
        planName: row.planName,
      });
    }

    assignVisitCell(vehicleMap.get(rowKey)!, row.visit, row.staffName);
  }

  return Array.from(dayMap.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, vehicleMap]) => ({
      date,
      rows: Array.from(vehicleMap.values()).sort((a, b) =>
        a.vehicleNumber.localeCompare(b.vehicleNumber),
      ),
    }));
}

export async function getFraudMetrics() {
  const [rejected] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(dcmsVisitsTable)
    .where(eq(dcmsVisitsTable.status, "rejected"));

  const [outsideRadius] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(dcmsVisitsTable)
    .where(and(eq(dcmsVisitsTable.status, "rejected"), eq(dcmsVisitsTable.rejectionReason, "Outside Service Area")));

  const gpsMismatch = await db
    .select({
      staffId: dcmsVisitsTable.staffId,
      staffName: staffTable.name,
      count: sql<number>`count(*)::int`,
    })
    .from(dcmsVisitsTable)
    .innerJoin(staffTable, eq(dcmsVisitsTable.staffId, staffTable.id))
    .where(eq(dcmsVisitsTable.status, "rejected"))
    .groupBy(dcmsVisitsTable.staffId, staffTable.name)
    .having(sql`count(*) >= 3`);

  return {
    rejectedUploads: rejected?.count ?? 0,
    outsideRadiusAttempts: outsideRadius?.count ?? 0,
    repeatedGpsMismatch: gpsMismatch,
    suspiciousActivity: gpsMismatch.length,
  };
}
