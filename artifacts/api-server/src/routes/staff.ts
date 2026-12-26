import { Router, type Request } from "express";
import { db } from "@workspace/db";
import { staffTable, attendanceTable, bookingsTable, branchesTable, usersTable, staffRoleMasterTable, staffLocationLogsTable, sessionsTable, serviceExecutionsTable, invoicesTable, dcmsVisitFeedbackTable } from "@workspace/db";
import { eq, and, sql, desc, inArray } from "drizzle-orm";
import { tenantFilters, tenantStamp, rowInScope, resolveEffectiveBranchId, BranchAccessDeniedError, assertBranchAccess } from "../middlewares/tenantScope";
import { generateEmployeeCode } from "../lib/staffEcosystem/profileCompletion";
import { recalculateStaffProfile } from "../lib/staffEcosystem/recalculate";
import { syncStaffLoginUser, setStaffPortalPassword, findStaffLoginUser } from "../lib/staffLoginSync";
import {
  attachOperationalRoles,
  assignOperationalRoles,
  getStaffIdsWithOperationalRole,
  getStaffOperationalRoles,
  operationalSlugToLegacyRole,
} from "../lib/staffEcosystem/operationalRoles";
import { isSupervisorStaff } from "../lib/staffEcosystem/staffCategory";
import {
  parseRequiredMobile,
  parseOptionalEmail,
  parseOptionalMobile,
  applyMobileField,
  applyOptionalEmailField,
  applyOptionalMobileField,
} from "../lib/contactFields";
import {
  handleLocationError,
  parseStaffLocation,
  recordStaffLocation,
  assertGpsAccuracy,
} from "../lib/staffLocation/locationService";
import { assertContactIdentityAvailable } from "../lib/contactIdentity";
import { uploadWatermarkedVisitPhoto } from "../lib/dcms/watermark";
import { validateCameraPhoto, ImageValidationError, type ExifPayload } from "../lib/dcms/imageValidation";
import { AttendanceSelfieError, assertSelfCheckInSelfie, selfCheckInProofRequired, isSelfCheckIn } from "../lib/staffAttendance/attendanceSelfie";
import { validateOfficeCheckout } from "../lib/staffAttendance/officeCheckout";
import { projectStaffList, projectStaffRecord } from "../lib/projections/staffProjection";
import {
  calculateStaffPayout,
  getStaffPayouts,
  approveStaffPayout,
  disburseStaffPayout,
} from "../lib/payroll/staffPayoutService";
import { calculateStaffRevenue } from "../lib/payroll/staffRevenueService";
import {
  checkStaffOperationalHistory,
  permanentlyDeleteStaff,
  deactivateAndOffboardStaff,
  reactivateStaff,
} from "../lib/staffLifecycleService";

const router = Router();

const SCOPE_COLS = {
  companyCol: staffTable.companyId,
  branchCol: staffTable.branchId,
  franchiseeCol: staffTable.franchiseeId,
  staffCol: staffTable.id,
};

router.get("/staff", async (req, res) => {
  try {
    const { branchId, role, isActive, verificationStatus, franchiseeId, forAssignment, roleSlug, staffCategory } = req.query as Record<string, string>;
    const conditions = [...tenantFilters(req, SCOPE_COLS)];
    const effectiveBranchId = resolveEffectiveBranchId(req, branchId);
    if (effectiveBranchId) conditions.push(eq(staffTable.branchId, effectiveBranchId));

    // Field staff may only see their own profile via list endpoint
    if (req.user?.role === "staff" && req.user.staffId) {
      conditions.push(eq(staffTable.id, req.user.staffId));
    }
    if (role) conditions.push(eq(staffTable.role, role as (typeof staffTable.role)["_"]["data"]));
    if (staffCategory) conditions.push(eq(staffTable.staffCategory, staffCategory as (typeof staffTable.staffCategory)["_"]["data"]));
    if (isActive !== undefined) conditions.push(eq(staffTable.isActive, isActive === "true"));
    else if (forAssignment === "true") conditions.push(eq(staffTable.isActive, true));
    if (verificationStatus) conditions.push(eq(staffTable.verificationStatus, verificationStatus as (typeof staffTable.verificationStatus)["_"]["data"]));
    if (franchiseeId) conditions.push(eq(staffTable.franchiseeId, parseInt(franchiseeId)));
    if (forAssignment === "true") {
      conditions.push(eq(staffTable.verificationStatus, "verified"));
      conditions.push(eq(staffTable.isActive, true));
    }

    let roleFilteredIds: number[] | null = null;
    if (roleSlug) {
      roleFilteredIds = await getStaffIdsWithOperationalRole(roleSlug);
      if (roleFilteredIds.length === 0) {
        return res.json([]);
      }
      conditions.push(inArray(staffTable.id, roleFilteredIds));
    }

    const where = conditions.length ? and(...conditions) : undefined;
    const data = await db.select({
      id: staffTable.id, userId: staffTable.userId, franchiseeId: staffTable.franchiseeId,
      employeeCode: staffTable.employeeCode, name: staffTable.name,
      profilePhotoUrl: staffTable.profilePhotoUrl,
      phone: staffTable.phone, email: staffTable.email, role: staffTable.role,
      staffCategory: staffTable.staffCategory,
      branchId: staffTable.branchId, branchName: branchesTable.name,
      monthlySalary: staffTable.monthlySalary, joiningDate: staffTable.joiningDate,
      verificationStatus: staffTable.verificationStatus, isActive: staffTable.isActive,
      profileCompletionPercent: staffTable.profileCompletionPercent,
      identityComplete: staffTable.identityComplete,
      documentsComplete: staffTable.documentsComplete,
      bankComplete: staffTable.bankComplete,
      addressComplete: staffTable.addressComplete,
      jobsCompletedThisMonth: sql<number>`(
        SELECT COUNT(*) FROM service_executions e
        WHERE e.assigned_staff_id = ${staffTable.id}
        AND e.status = 'completed'
        AND DATE_TRUNC('month', e.scheduled_date::date) = DATE_TRUNC('month', NOW())
      )`,
      rating: sql<number>`0`,
      todayAttendanceStatus: sql<string | null>`(
        SELECT a.status FROM attendance a
        WHERE a.staff_id = ${staffTable.id}
        AND a.date = CURRENT_DATE
        ORDER BY a.id DESC LIMIT 1
      )`,
      createdAt: staffTable.createdAt,
    }).from(staffTable)
      .leftJoin(branchesTable, eq(staffTable.branchId, branchesTable.id))
      .where(where);

    const withRoles = await attachOperationalRoles(data);
    return res.json(projectStaffList(withRoles, req.user));
  } catch (err) {
    if (err instanceof BranchAccessDeniedError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    req.log.error({ err }, "List staff error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

async function loadStaffInScope(req: Request, id: number) {
  const [staff] = await db.select().from(staffTable).where(eq(staffTable.id, id)).limit(1);
  if (!staff) return null;
  if (!rowInScope(req, { ...staff, staffId: staff.id })) return null;
  return staff;
}

async function validateReportingManager(
  req: Request,
  reportingManagerId: number,
): Promise<string | null> {
  const manager = await loadStaffInScope(req, reportingManagerId);
  if (!manager) return "Reporting manager not found";
  if (!manager.isActive) return "Reporting manager must be active";
  if (!isSupervisorStaff(manager)) return "Reporting manager must be a supervisor";
  return null;
}

router.post("/staff", async (req, res) => {
  try {
    const {
      name, phone, email, role, branchId, franchiseeId,
      monthlySalary, joiningDate, localAddress, permanentAddress,
      guardianName, guardianPhone, aadhaar, pan,
      bankAccountName, bankAccountNumber, bankIfsc, bankPassbookUrl, agreementUrl,
      operationalRoleIds,
      initialPassword,
      staffCategory: staffCategoryRaw,
      reportingManagerId,
    } = req.body;

    const staffCategory = staffCategoryRaw === "supervisor" ? "supervisor" : "cleaning_staff";

    if (!name || !branchId) {
      return res.status(400).json({ error: "name and branchId are required" });
    }
    assertBranchAccess(req, Number(branchId));

    let resolvedRole = role;
    const roleIds: number[] = Array.isArray(operationalRoleIds)
      ? operationalRoleIds.map(Number).filter(n => Number.isFinite(n) && n > 0)
      : [];

    if (staffCategory === "supervisor") {
      resolvedRole = "supervisor";
    } else {
      if (!resolvedRole && roleIds.length > 0) {
        const roles = await db.select({ slug: staffRoleMasterTable.slug })
          .from(staffRoleMasterTable)
          .where(inArray(staffRoleMasterTable.id, roleIds))
          .limit(1);
        if (roles[0]) resolvedRole = operationalSlugToLegacyRole(roles[0].slug);
      }
      if (!resolvedRole) {
        return res.status(400).json({ error: "operationalRoleIds is required for cleaning staff" });
      }
    }

    let parsedReportingManagerId: number | undefined;
    if (reportingManagerId !== undefined && reportingManagerId !== null && reportingManagerId !== "") {
      parsedReportingManagerId = parseInt(String(reportingManagerId), 10);
      if (!Number.isFinite(parsedReportingManagerId) || parsedReportingManagerId <= 0) {
        return res.status(400).json({ error: "Invalid reportingManagerId" });
      }
      if (staffCategory !== "cleaning_staff") {
        return res.status(400).json({ error: "Only cleaning staff can have a reporting manager" });
      }
      const managerErr = await validateReportingManager(req, parsedReportingManagerId);
      if (managerErr) return res.status(400).json({ error: managerErr });
    }

    const phoneResult = parseRequiredMobile(phone);
    if (!phoneResult.ok) return res.status(400).json({ error: phoneResult.error });

    const emailResult = parseOptionalEmail(email);
    if (!emailResult.ok) return res.status(400).json({ error: emailResult.error });

    const identityCheck = await assertContactIdentityAvailable(
      phoneResult.value,
      emailResult.value,
    );
    if (!identityCheck.ok) return res.status(identityCheck.status).json(identityCheck.body);

    const guardianPhoneResult = parseOptionalMobile(guardianPhone);
    if (!guardianPhoneResult.ok) return res.status(400).json({ error: guardianPhoneResult.error });

    const values = tenantStamp(req, {
      name, phone: identityCheck.identity.phone, email: identityCheck.identity.email, role: resolvedRole,
      staffCategory,
      branchId: parseInt(branchId),
      franchiseeId: franchiseeId ? parseInt(franchiseeId) : undefined,
      reportingManagerId: parsedReportingManagerId,
      monthlySalary: monthlySalary?.toString(),
      joiningDate, localAddress, permanentAddress,
      guardianName, guardianPhone: guardianPhoneResult.value, aadhaar, pan,
      bankAccountName, bankAccountNumber, bankIfsc,
      bankPassbookUrl, agreementUrl,
      verificationStatus: "pending" as const,
    });
    const [staff] = await db.insert(staffTable).values(values as typeof staffTable.$inferInsert).returning();
    const employeeCode = generateEmployeeCode(staff.id);
    const [updated] = await db.update(staffTable).set({ employeeCode, updatedAt: new Date() })
      .where(eq(staffTable.id, staff.id)).returning();
    await recalculateStaffProfile(staff.id);
    if (roleIds.length > 0) {
      await assignOperationalRoles(staff.id, roleIds);
    }
    const operationalRoles = await getStaffOperationalRoles(staff.id);

    let loginAccount: { userId: number; phone: string } | null = null;
    if (initialPassword) {
      try {
        const staffRow = updated ?? staff;
        loginAccount = await createStaffLoginAccount(staffRow, String(initialPassword));
      } catch (accountErr) {
        req.log.warn({ err: accountErr, staffId: staff.id }, "Staff created but login account failed");
        return res.status(201).json({
          ...(updated ?? staff),
          operationalRoles,
          loginWarning: accountErr instanceof Error ? accountErr.message : "Failed to create login account",
        });
      }
    }

    return res.status(201).json({
      ...(updated ?? staff),
      operationalRoles,
      userId: loginAccount?.userId ?? null,
      loginCreated: Boolean(loginAccount),
      phone: loginAccount?.phone ?? (updated ?? staff).phone,
    });
  } catch (err) {
    req.log.error({ err }, "Create staff error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

async function createStaffLoginAccount(
  staffMember: typeof staffTable.$inferSelect,
  password: string,
) {
  const existing = await findStaffLoginUser(staffMember);
  if (!existing) {
    const identityCheck = await assertContactIdentityAvailable(
      staffMember.phone,
      staffMember.email,
      { entity: "staff", id: staffMember.id },
    );
    if (!identityCheck.ok) {
      throw new Error(identityCheck.body.error as string);
    }
  }

  const result = await setStaffPortalPassword(staffMember, password);
  return { userId: result.userId, phone: result.phone, repaired: result.repaired };
}

router.get("/staff/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const inScope = await loadStaffInScope(req, id);
    if (!inScope) return res.status(404).json({ error: "Staff not found" });

    const [staff] = await db.select({
      id: staffTable.id, userId: staffTable.userId, franchiseeId: staffTable.franchiseeId,
      name: staffTable.name, phone: staffTable.phone, email: staffTable.email, role: staffTable.role,
      branchId: staffTable.branchId, branchName: branchesTable.name,
      monthlySalary: staffTable.monthlySalary, joiningDate: staffTable.joiningDate,
      localAddress: staffTable.localAddress, permanentAddress: staffTable.permanentAddress,
      guardianName: staffTable.guardianName, guardianPhone: staffTable.guardianPhone,
      aadhaar: staffTable.aadhaar, pan: staffTable.pan,
      bankAccountName: staffTable.bankAccountName, bankAccountNumber: staffTable.bankAccountNumber,
      bankIfsc: staffTable.bankIfsc, bankPassbookUrl: staffTable.bankPassbookUrl,
      agreementUrl: staffTable.agreementUrl,
      verificationStatus: staffTable.verificationStatus, verificationNotes: staffTable.verificationNotes,
      verifiedAt: staffTable.verifiedAt, isActive: staffTable.isActive,
      createdAt: staffTable.createdAt,
    }).from(staffTable)
      .leftJoin(branchesTable, eq(staffTable.branchId, branchesTable.id))
      .where(eq(staffTable.id, id));

    // Phase 5.2: staffId removed from bookings — recent jobs via service_executions
    const { serviceExecutionsTable } = await import("@workspace/db");
    const recentBookings = await db.select().from(serviceExecutionsTable)
      .where(eq(serviceExecutionsTable.assignedStaffId, id))
      .orderBy(desc(serviceExecutionsTable.createdAt)).limit(5);

    const attendanceSummary = await db.select({
      status: attendanceTable.status,
      cnt: sql<number>`count(*)`,
    }).from(attendanceTable).where(eq(attendanceTable.staffId, id)).groupBy(attendanceTable.status);

    const summary = {
      presentDays: Number(attendanceSummary.find(a => a.status === "present")?.cnt ?? 0),
      absentDays: Number(attendanceSummary.find(a => a.status === "absent")?.cnt ?? 0),
      lateDays: Number(attendanceSummary.find(a => a.status === "late")?.cnt ?? 0),
    };

    return res.json(projectStaffRecord({ ...staff, recentBookings, attendanceSummary: summary }, req.user));
  } catch (err) {
    req.log.error({ err }, "Get staff error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/staff/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const existingStaff = await loadStaffInScope(req, id);
    if (!existingStaff) return res.status(404).json({ error: "Staff not found" });
    const allowed = [
      "name", "phone", "email", "role", "branchId", "franchiseeId", "monthlySalary",
      "joiningDate", "localAddress", "permanentAddress", "guardianName", "guardianPhone",
      "aadhaar", "pan", "bankAccountName", "bankAccountNumber", "bankIfsc",
      "bankPassbookUrl", "agreementUrl", "isActive",
    ];
    const updateData: Record<string, unknown> = { updatedAt: new Date() };
    for (const key of allowed) {
      if (req.body[key] !== undefined && !["phone", "email", "guardianPhone"].includes(key)) {
        updateData[key] = req.body[key];
      }
    }

    const phoneField = applyMobileField(req.body, "phone", updateData);
    if (!phoneField.ok) return res.status(400).json({ error: phoneField.error });
    const emailField = applyOptionalEmailField(req.body, "email", updateData);
    if (!emailField.ok) return res.status(400).json({ error: emailField.error });
    const guardianField = applyOptionalMobileField(req.body, "guardianPhone", updateData);
    if (!guardianField.ok) return res.status(400).json({ error: guardianField.error });

    if (updateData.phone !== undefined || updateData.email !== undefined) {
      const identityCheck = await assertContactIdentityAvailable(
        typeof updateData.phone === "string" ? updateData.phone : existingStaff.phone,
        updateData.email !== undefined ? updateData.email : existingStaff.email,
        { entity: "staff", id },
      );
      if (!identityCheck.ok) return res.status(identityCheck.status).json(identityCheck.body);
      if (typeof updateData.phone === "string") updateData.phone = identityCheck.identity.phone;
      if (updateData.email !== undefined) updateData.email = identityCheck.identity.email;
    }

    // Role-based privilege check: non-central callers cannot alter salary, banking, identity or role
    const isCentral = req.user?.role === "superadmin" || req.user?.role === "central_admin" || (req.user?.role === "admin" && !req.user?.branchId);
    if (!isCentral) {
      delete updateData.monthlySalary;
      delete updateData.aadhaar;
      delete updateData.pan;
      delete updateData.bankAccountName;
      delete updateData.bankAccountNumber;
      delete updateData.bankIfsc;
      delete updateData.bankPassbookUrl;
      delete updateData.agreementUrl;
      delete updateData.role;
    }

    const [staff] = await db.update(staffTable).set(updateData).where(eq(staffTable.id, id)).returning();
    if (staff) await syncStaffLoginUser(staff);
    return res.json(projectStaffRecord(staff, req.user));
  } catch (err) {
    req.log.error({ err }, "Update staff error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * PRD v6.5.0 (STAFF-025): Staff Deletion Preflight Check
 * Returns whether staff can be permanently deleted (0 operational records) or must be deactivated.
 */
router.get("/staff/:id/deletion-check", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const existing = await loadStaffInScope(req, id);
    if (!existing) return res.status(404).json({ error: "Staff not found" });

    const history = await checkStaffOperationalHistory(id);
    return res.json(history);
  } catch (err) {
    req.log.error({ err }, "Staff deletion check error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * PRD v6.5.0 (STAFF-025): Safe Staff Deletion & Guarded Deactivation
 * - Permanently deletes staff strictly if zero operational records exist.
 * - If history exists, returns HTTP 409 Conflict with operational breakdown.
 * - If forceDeactivate=true or action="deactivate", executes graceful deactivation.
 */
router.delete("/staff/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const userRole = req.user?.role;
    if (!userRole || !["superadmin", "central_admin", "admin", "branch_manager", "city_admin"].includes(userRole)) {
      return res.status(403).json({ error: "Only administrators can delete or offboard staff members" });
    }

    const existing = await loadStaffInScope(req, id);
    if (!existing) return res.status(404).json({ error: "Staff not found" });

    const forceDeactivate =
      req.query.forceDeactivate === "true" ||
      req.body?.forceDeactivate === true ||
      req.body?.action === "deactivate";

    if (forceDeactivate) {
      const result = await deactivateAndOffboardStaff(id, {
        reason: req.body?.reason || (typeof req.query.reason === "string" ? req.query.reason : undefined),
        actionUserId: req.user?.id,
      });
      return res.json(result);
    }

    const history = await checkStaffOperationalHistory(id);
    if (!history.canDelete) {
      return res.status(409).json({
        error: "Staff member cannot be permanently deleted because operational history exists.",
        code: "STAFF_HAS_OPERATIONAL_HISTORY",
        canDeactivate: true,
        counts: history.counts,
        totalHistoricalRecords: history.totalHistoricalRecords,
      });
    }

    const result = await permanentlyDeleteStaff(id);
    return res.json(result);
  } catch (err) {
    req.log.error({ err }, "Delete staff error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

/**
 * PRD v6.5.0 (STAFF-025): Graceful Staff Deactivation & Offboarding
 */
router.post("/staff/:id/deactivate", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const userRole = req.user?.role;
    if (!userRole || !["superadmin", "central_admin", "admin", "branch_manager", "city_admin"].includes(userRole)) {
      return res.status(403).json({ error: "Only administrators can deactivate staff members" });
    }

    const existing = await loadStaffInScope(req, id);
    if (!existing) return res.status(404).json({ error: "Staff not found" });

    const result = await deactivateAndOffboardStaff(id, {
      reason: req.body?.reason,
      actionUserId: req.user?.id,
    });
    return res.json(result);
  } catch (err) {
    req.log.error({ err }, "Deactivate staff error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

/**
 * PRD v6.5.0 (STAFF-025): Staff Reactivation
 */
router.post("/staff/:id/reactivate", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const userRole = req.user?.role;
    if (!userRole || !["superadmin", "central_admin", "admin", "branch_manager", "city_admin"].includes(userRole)) {
      return res.status(403).json({ error: "Only administrators can reactivate staff members" });
    }

    const existing = await loadStaffInScope(req, id);
    if (!existing) return res.status(404).json({ error: "Staff not found" });

    const result = await reactivateStaff(id, {
      actionUserId: req.user?.id,
    });
    return res.json(result);
  } catch (err) {
    req.log.error({ err }, "Reactivate staff error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

router.post("/staff/:id/verify", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!(await loadStaffInScope(req, id))) return res.status(404).json({ error: "Staff not found" });
    const { action, notes } = req.body as { action: "verified" | "rejected" | "suspended"; notes?: string };
    if (!["verified", "rejected", "suspended"].includes(action)) {
      return res.status(400).json({ error: "action must be 'verified', 'rejected', or 'suspended'" });
    }
    const [staff] = await db.update(staffTable).set({
      verificationStatus: action,
      verificationNotes: notes,
      verifiedAt: action === "verified" ? new Date() : null,
      updatedAt: new Date(),
    }).where(eq(staffTable.id, id)).returning();
    if (staff) await syncStaffLoginUser(staff);
    return res.json(staff);
  } catch (err) {
    req.log.error({ err }, "Verify staff error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/staff/:id/create-account", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staffMember = await loadStaffInScope(req, id);
    if (!staffMember) return res.status(404).json({ error: "Staff not found" });

    const { password } = req.body;
    if (!password) return res.status(400).json({ error: "password is required" });

    if (staffMember.verificationStatus === "rejected" || staffMember.verificationStatus === "suspended") {
      return res.status(400).json({ error: "Cannot create login account for rejected or suspended staff" });
    }

    const result = await createStaffLoginAccount(staffMember, password);
    return res.json({
      message: result.repaired ? "Login account repaired" : "Account created",
      userId: result.userId,
      phone: result.phone,
      repaired: result.repaired,
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("already exists")) {
      return res.status(400).json({ error: err.message });
    }
    req.log.error({ err }, "Create staff account error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/staff/:id/reset-password", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staffMember = await loadStaffInScope(req, id);
    if (!staffMember) return res.status(404).json({ error: "Staff not found" });

    const { password } = req.body;
    if (!password || String(password).length < 6) {
      return res.status(400).json({ error: "Password must be at least 6 characters" });
    }

    const result = await setStaffPortalPassword(staffMember, password);
    await db
      .update(sessionsTable)
      .set({ revokedAt: new Date() })
      .where(eq(sessionsTable.userId, result.userId));

    return res.json({
      message: result.repaired ? "Login account repaired and password set" : "Password reset",
      userId: result.userId,
      phone: result.phone,
      repaired: result.repaired,
    });
  } catch (err) {
    if (err instanceof Error && err.message.includes("already exists")) {
      return res.status(400).json({ error: err.message });
    }
    req.log.error({ err }, "Reset staff password error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/staff/:id/performance", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staff = await loadStaffInScope(req, id);
    if (!staff) return res.status(404).json({ error: "Staff not found" });
    const { month } = req.query as Record<string, string>;
    const monthFilter = month || new Date().toISOString().slice(0, 7);

    // Phase 5.2: staff/rating/amount removed from bookings — use executions; rating/revenue stub 0
    const { serviceExecutionsTable } = await import("@workspace/db");
    const [jobsResult, attendanceResult] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(serviceExecutionsTable)
        .where(and(
          eq(serviceExecutionsTable.assignedStaffId, id),
          eq(serviceExecutionsTable.status, "completed"),
          sql`TO_CHAR(${serviceExecutionsTable.scheduledDate}::date, 'YYYY-MM') = ${monthFilter}`,
        )),
      db.select({ count: sql<number>`count(*)` }).from(attendanceTable)
        .where(and(
          eq(attendanceTable.staffId, id),
          eq(attendanceTable.status, "present"),
          sql`TO_CHAR(${attendanceTable.date}::date, 'YYYY-MM') = ${monthFilter}`,
        )),
    ]);

    const [revBreakdown, ratingResult] = await Promise.all([
      calculateStaffRevenue(id, monthFilter),
      db.select({
        avgRating: sql<string>`COALESCE(ROUND(AVG(COALESCE(${dcmsVisitFeedbackTable.ratingScore}, CASE WHEN ${dcmsVisitFeedbackTable.rating} = 'yes' THEN 5 ELSE 1 END))::numeric, 1), 0)`,
      })
      .from(dcmsVisitFeedbackTable)
      .where(eq(dcmsVisitFeedbackTable.staffId, id)),
    ]);

    const jobsCompleted = Number(jobsResult[0]?.count ?? 0);
    const averageRating = Number(ratingResult[0]?.avgRating ?? 0);
    const attendanceDays = Number(attendanceResult[0]?.count ?? 0);
    const revenueGenerated = revBreakdown.totalRevenue;
    const efficiencyScore = Math.round((jobsCompleted * 0.4 + averageRating * 10 * 0.4 + attendanceDays * 0.2) * 10) / 10;

    return res.json({
      staffId: id,
      staffName: staff.name,
      jobsCompleted,
      revenueGenerated,
      averageRating,
      attendanceDays,
      efficiencyScore,
      month: monthFilter,
      revenueBreakdown: {
        executionRevenue: revBreakdown.executionRevenue,
        subscriptionRevenue: revBreakdown.subscriptionRevenue,
        activeSubscriptionsCount: revBreakdown.activeSubscriptionsCount,
      },
    });
  } catch (err) {
    req.log.error({ err }, "Staff performance error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/staff/:id/attendance", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!(await loadStaffInScope(req, id))) return res.status(404).json({ error: "Staff not found" });
    const { month } = req.query as Record<string, string>;
    const monthFilter = month || new Date().toISOString().slice(0, 7);
    const data = await db.select().from(attendanceTable)
      .where(and(eq(attendanceTable.staffId, id), sql`TO_CHAR(${attendanceTable.date}::date, 'YYYY-MM') = ${monthFilter}`))
      .orderBy(desc(attendanceTable.date));
    return res.json(data);
  } catch (err) {
    req.log.error({ err }, "Staff attendance error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

async function handleStaffAttendance(req: Request, res: Response) {
  try {
    const staffId = parseInt(req.params.id);
    if (isNaN(staffId)) return res.status(400).json({ error: "Invalid staff ID" });

    const staff = await loadStaffInScope(req, staffId);
    if (!staff) return res.status(404).json({ error: "Staff not found" });

    // PRD v4.2 (OPS-001): Attendance Verification Gating
    // Inactive, pending, rejected, or suspended staff cannot record shift attendance
    if (!staff.isActive) {
      return res.status(403).json({
        error: "Inactive staff members cannot record attendance",
        code: "STAFF_INACTIVE",
      });
    }

    if (staff.verificationStatus !== "verified") {
      return res.status(403).json({
        error: `Staff member must be verified by an administrator before recording attendance (current status: ${staff.verificationStatus})`,
        code: "STAFF_NOT_VERIFIED",
      });
    }

    const { date, status, checkInTime, checkOutTime, notes, imageBase64, exif, capturedAt } = req.body as {
      date?: string;
      status?: string;
      checkInTime?: string;
      checkOutTime?: string;
      notes?: string;
      imageBase64?: unknown;
      exif?: ExifPayload | null;
      capturedAt?: string;
    };

    if (!date) {
      return res.status(400).json({ error: "date is required" });
    }

    // Status is required for check-in; for punch-out without status, it can default to existing status
    if (!status && !checkOutTime) {
      return res.status(400).json({ error: "date and status are required" });
    }

    const VALID_STATUSES = ["present", "absent", "late", "half_day"] as const;
    if (status && !VALID_STATUSES.includes(status as any)) {
      return res.status(400).json({
        error: `Invalid attendance status. Expected one of: ${VALID_STATUSES.join(", ")}`,
        code: "INVALID_STATUS",
      });
    }

    const [already] = await db.select().from(attendanceTable)
      .where(and(eq(attendanceTable.staffId, staffId), eq(attendanceTable.date, date)))
      .limit(1);

    // Punch-out / Update branch (SEC-P1-04)
    if (checkOutTime) {
      if (!already) {
        // Field staff cannot punch out without an existing check-in for the day
        if (req.user?.role === "staff") {
          return res.status(400).json({
            error: "Cannot punch out without prior check-in for this date",
            code: "PUNCH_OUT_WITHOUT_CHECK_IN",
          });
        }
        // Admin or supervisor creating full day record falls through to insert
      } else {
        // Attendance record exists - validate punch-out status transition
        const ALLOWED_PUNCH_OUT_FROM = ["present", "half_day", "late"];
        if (!ALLOWED_PUNCH_OUT_FROM.includes(already.status)) {
          return res.status(400).json({
            error: `Cannot punch out: staff attendance status is ${already.status}`,
            code: "INVALID_PUNCHOUT_STATUS",
          });
        }

        // Validate target status if status is specified in request
        const targetStatus = (status ?? already.status) as "present" | "absent" | "late" | "half_day";
        if (targetStatus === "absent") {
          return res.status(400).json({
            error: "Cannot transition status to absent during punch-out",
            code: "INVALID_PUNCHOUT_STATUS",
          });
        }

        // Idempotency check: if checkOutTime and status match existing, return existing
        if (already.checkOutTime === checkOutTime && (!status || status === already.status)) {
          return res.status(200).json(already);
        }

        // Prevent a second self-checkout from silently rewriting the first.
        if (req.user?.role === "staff" && already.checkOutTime) {
          return res.status(409).json({
            error: "You have already checked out today.",
            code: "ALREADY_CHECKED_OUT",
          });
        }

        // Only staff self-checkout requires the assigned-office geofence.
        // Admin attendance corrections retain the existing override path.
        const isSelfCheckout = req.user?.role === "staff" && req.user?.staffId === staffId;
        let checkoutLocation: ReturnType<typeof parseStaffLocation> = null;
        let verifiedCheckout: ReturnType<typeof validateOfficeCheckout> | null = null;
        if (isSelfCheckout) {
          const [office] = await db.select({
            latitude: branchesTable.officeLatitude,
            longitude: branchesTable.officeLongitude,
            radius: branchesTable.officeGeofenceRadiusMeters,
          }).from(branchesTable).where(eq(branchesTable.id, staff.branchId)).limit(1);
          if (office?.latitude == null || office?.longitude == null) {
            return res.status(409).json({
              error: "Office check-out is not configured for your branch. Ask your manager to set the office GPS location.",
              code: "OFFICE_LOCATION_NOT_CONFIGURED",
            });
          }
          try {
            checkoutLocation = parseStaffLocation(req.body as Record<string, unknown>, { required: true });
            if (checkoutLocation!.accuracy == null) {
              return res.status(400).json({ error: "GPS accuracy is required for office check-out.", code: "LOCATION_REQUIRED" });
            }
            assertGpsAccuracy(checkoutLocation!.accuracy, true);
            verifiedCheckout = validateOfficeCheckout(
              checkoutLocation!.latitude, checkoutLocation!.longitude,
              office.latitude, office.longitude, office.radius,
            );
          } catch (err) {
            const handled = handleLocationError(err);
            if (handled) return res.status(handled.status).json(handled.body);
            throw err;
          }
        }

        const [updated] = await db.update(attendanceTable)
          .set({
            checkOutTime,
            status: targetStatus as any,
            notes: notes !== undefined ? (already.notes ? `${already.notes}; ${notes}` : notes) : already.notes,
          })
          .where(eq(attendanceTable.id, already.id))
          .returning();

        if (checkoutLocation && verifiedCheckout) {
          await recordStaffLocation({
            staffId, action: "attendance",
            latitude: checkoutLocation.latitude,
            longitude: checkoutLocation.longitude,
            accuracy: checkoutLocation.accuracy,
            geoFenceVerified: true,
            geoFenceRadiusMeters: verifiedCheckout.geoFenceRadiusMeters,
            distanceMeters: verifiedCheckout.distanceMeters,
            targetLatitude: verifiedCheckout.targetLatitude,
            targetLongitude: verifiedCheckout.targetLongitude,
            metadata: { status: targetStatus, date, checkOutTime, event: "punch_out", officeVerified: true },
          });
        } else if (!isSelfCheckout) {
          try {
            const location = parseStaffLocation(req.body as Record<string, unknown>, { required: false });
            if (location) {
              await recordStaffLocation({
                staffId, action: "attendance",
                latitude: location.latitude, longitude: location.longitude, accuracy: location.accuracy,
                metadata: { status: targetStatus, date, checkOutTime, event: "admin_punch_out" },
              });
            }
          } catch {
            // Optional GPS evidence remains non-blocking for administrator corrections.
          }
        }

        return res.status(200).json(updated);
      }
    } else if (already) {
      // No checkOutTime provided, but record already exists
      // Check if admin/manager is updating status
      if (status && status !== already.status && req.user?.role !== "staff") {
        const [updated] = await db.update(attendanceTable)
          .set({
            status: status as any,
            checkInTime: checkInTime ?? already.checkInTime,
            notes: notes !== undefined ? notes : already.notes,
          })
          .where(eq(attendanceTable.id, already.id))
          .returning();
        return res.status(200).json(updated);
      }

      // Idempotent check-in retry
      return res.status(200).json(already);
    }

    const effectiveStatus = (status ?? "present") as "present" | "absent" | "late" | "half_day";
    const roles = await getStaffOperationalRoles(staffId);
    const proofRequired = selfCheckInProofRequired({
      actorRole: req.user?.role,
      actorStaffId: req.user?.staffId ?? null,
      targetStaffId: staffId,
      status: effectiveStatus,
      roleSlugs: roles.map(r => r.roleSlug),
    });

    let selfiePhotoUrl: string | null = null;

    if (proofRequired) {
      try {
        const selfie = assertSelfCheckInSelfie(imageBase64);
        const location = parseStaffLocation(req.body as Record<string, unknown>, { required: true });
        validateCameraPhoto(selfie, exif, { capturedAt });
        const now = new Date();
        selfiePhotoUrl = await uploadWatermarkedVisitPhoto({
          imageBase64: selfie,
          dateTime: now.toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
          latitude: location!.latitude,
          longitude: location!.longitude,
          staffName: staff.name,
          outcomeLabel: "ATTENDANCE CHECK-IN",
          tags: ["attendance-selfie"],
          folder: "cwp/attendance-selfies",
        });
        await recordStaffLocation({
          staffId,
          action: "attendance",
          latitude: location!.latitude,
          longitude: location!.longitude,
          accuracy: location!.accuracy,
          metadata: { status: effectiveStatus, date, selfiePhotoUrl },
        });
      } catch (checkInErr) {
        if (checkInErr instanceof AttendanceSelfieError) {
          return res.status(400).json({ error: checkInErr.message, code: checkInErr.code });
        }
        if (checkInErr instanceof ImageValidationError) {
          return res.status(422).json({ error: checkInErr.message, code: "INVALID_SELFIE" });
        }
        const handled = handleLocationError(checkInErr);
        if (handled) return res.status(handled.status).json(handled.body);
        if (checkInErr instanceof Error && /cloudinary/i.test(checkInErr.message)) {
          return res.status(503).json({ error: "Photo upload is not configured. Try again later." });
        }
        throw checkInErr;
      }
    }

    // DCC-only staff are exempt from a mandatory selfie under the existing
    // proof policy, but their morning field check-in must still record GPS.
    if (!proofRequired && isSelfCheckIn({
      actorRole: req.user?.role,
      actorStaffId: req.user?.staffId ?? null,
      targetStaffId: staffId,
      status: effectiveStatus,
    })) {
      try {
        const location = parseStaffLocation(req.body as Record<string, unknown>, { required: true });
        await recordStaffLocation({
          staffId, action: "attendance",
          latitude: location!.latitude, longitude: location!.longitude,
          accuracy: location!.accuracy,
          metadata: { status: effectiveStatus, date, event: "punch_in" },
        });
      } catch (err) {
        const handled = handleLocationError(err);
        if (handled) return res.status(handled.status).json(handled.body);
        throw err;
      }
    }

    const [attendance] = await db.insert(attendanceTable).values({
      staffId,
      date,
      status: effectiveStatus as any,
      checkInTime,
      checkOutTime,
      notes,
      selfiePhotoUrl,
    }).returning();
    return res.status(201).json(attendance);
  } catch (err) {
    req.log.error({ err }, "Mark attendance error");
    return res.status(500).json({ error: "Internal server error" });
  }
}

router.post("/staff/:id/attendance", handleStaffAttendance);
router.patch("/staff/:id/attendance", handleStaffAttendance);

router.post("/staff/:id/test-job-alert", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staffMember = await loadStaffInScope(req, id);
    if (!staffMember) return res.status(404).json({ error: "Staff not found" });

    const { sendStaffJobTestAlert } = await import("../lib/push/staffJobNotify");
    const result = await sendStaffJobTestAlert(id, staffMember.name);

    if (!result.ok) {
      return res.status(result.skipped ? 400 : 500).json(result);
    }

    return res.json(result);
  } catch (err) {
    req.log.error({ err }, "Staff test job alert error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/staff/:id/location-logs", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!(await loadStaffInScope(req, id))) return res.status(404).json({ error: "Staff not found" });
    const { month, limit: limitStr } = req.query as Record<string, string>;
    const monthFilter = month || new Date().toISOString().slice(0, 7);
    const rowLimit = Math.min(parseInt(limitStr ?? "100", 10) || 100, 500);

    const data = await db.select({
      id: staffLocationLogsTable.id,
      staffId: staffLocationLogsTable.staffId,
      bookingId: staffLocationLogsTable.bookingId,
      action: staffLocationLogsTable.action,
      latitude: staffLocationLogsTable.latitude,
      longitude: staffLocationLogsTable.longitude,
      accuracyMeters: staffLocationLogsTable.accuracyMeters,
      geoFenceVerified: staffLocationLogsTable.geoFenceVerified,
      geoFenceRadiusMeters: staffLocationLogsTable.geoFenceRadiusMeters,
      distanceMeters: staffLocationLogsTable.distanceMeters,
      targetLatitude: staffLocationLogsTable.targetLatitude,
      targetLongitude: staffLocationLogsTable.targetLongitude,
      recordedAt: staffLocationLogsTable.recordedAt,
      metadata: staffLocationLogsTable.metadata,
    }).from(staffLocationLogsTable)
      .where(and(
        eq(staffLocationLogsTable.staffId, id),
        sql`TO_CHAR(${staffLocationLogsTable.recordedAt}::date, 'YYYY-MM') = ${monthFilter}`,
      ))
      .orderBy(desc(staffLocationLogsTable.recordedAt))
      .limit(rowLimit);

    return res.json(data);
  } catch (err) {
    req.log.error({ err }, "Staff location logs error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Staff Compensation & Payouts (STAFF-018) ───────────────────────────────

router.get("/staff/me/earnings", async (req, res) => {
  try {
    const staffId = req.user?.staffId;
    if (!staffId) return res.status(403).json({ error: "Staff account required" });

    const currentMonth = new Date().toISOString().slice(0, 7);
    const payouts = await getStaffPayouts(staffId);
    let currentPeriod = payouts.find(p => p.periodMonth === currentMonth);

    if (!currentPeriod) {
      try {
        currentPeriod = await calculateStaffPayout(staffId, currentMonth);
      } catch (err) {
        req.log.warn({ err, staffId }, "Failed to generate on-demand current month payout");
      }
    }

    return res.json({
      staffId,
      currentMonth,
      currentPeriod: currentPeriod ?? null,
      history: payouts,
    });
  } catch (err) {
    req.log.error({ err }, "Staff me earnings error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/staff/:id/payouts", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staff = await loadStaffInScope(req, id);
    if (!staff) return res.status(404).json({ error: "Staff not found" });

    // Supervisors cannot view staff compensation/payouts (SEC-028)
    if (req.user?.role === "supervisor") {
      return res.status(403).json({ error: "Supervisors are not authorized to view staff compensation" });
    }

    const payouts = await getStaffPayouts(id);
    return res.json(payouts);
  } catch (err) {
    req.log.error({ err }, "Get staff payouts error");
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/staff/:id/payouts/calculate", async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const staff = await loadStaffInScope(req, id);
    if (!staff) return res.status(404).json({ error: "Staff not found" });

    if (req.user?.role === "supervisor") {
      return res.status(403).json({ error: "Supervisors are not authorized to calculate staff compensation" });
    }

    const { periodMonth, deductions, incentives, notes, forceRecalculate } = req.body;
    const targetMonth = periodMonth || new Date().toISOString().slice(0, 7);

    const payout = await calculateStaffPayout(id, targetMonth, {
      deductions: deductions !== undefined ? Number(deductions) : undefined,
      incentives: incentives !== undefined ? Number(incentives) : undefined,
      notes,
      forceRecalculate: Boolean(forceRecalculate),
    });

    return res.json(payout);
  } catch (err) {
    req.log.error({ err }, "Calculate staff payout error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

router.post("/staff/payouts/:payoutId/approve", async (req, res) => {
  try {
    const payoutId = parseInt(req.params.payoutId);
    if (req.user?.role !== "superadmin" && req.user?.role !== "central_admin" && req.user?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can approve staff payouts" });
    }

    const payout = await approveStaffPayout(payoutId, req.user.id);
    return res.json(payout);
  } catch (err) {
    req.log.error({ err }, "Approve staff payout error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

router.post("/staff/payouts/:payoutId/disburse", async (req, res) => {
  try {
    const payoutId = parseInt(req.params.payoutId);
    if (req.user?.role !== "superadmin" && req.user?.role !== "central_admin" && req.user?.role !== "admin") {
      return res.status(403).json({ error: "Only administrators can disburse staff payouts" });
    }

    const { paymentMethod, transactionReference, notes } = req.body;
    const payout = await disburseStaffPayout(payoutId, req.user.id, {
      paymentMethod,
      transactionReference,
      notes,
    });

    return res.json(payout);
  } catch (err) {
    req.log.error({ err }, "Disburse staff payout error");
    return res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
  }
});

export default router;
