import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { queuedFetch } from "@/services/queuedApi";

async function dcmsFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    credentials: "include",
    ...opts,
    headers: { "Content-Type": "application/json", ...opts?.headers },
  });
  if (!res.ok) {
    const bodyText = await res.text();
    let message = res.statusText || "Request failed";
    try {
      const parsed = JSON.parse(bodyText) as { error?: string; code?: string };
      if (parsed.error?.trim()) message = parsed.error;
      else if (parsed.code === "PAYLOAD_TOO_LARGE") message = "Photo upload too large — try lower camera resolution";
    } catch {
      if (bodyText.trim()) message = bodyText.slice(0, 200);
    }
    const err = new Error(message) as Error & { status?: number; body?: string };
    err.status = res.status;
    err.body = bodyText;
    throw err;
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

async function dcmsStaffMutate<T>(
  path: string,
  data: Record<string, unknown>,
  label: string,
): Promise<T | { queued: true }> {
  const result = await queuedFetch(
    `/api${path}`,
    {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    },
    { operationType: "staff_visit", label },
  );
  if (result.queued) return { queued: true };
  if (!result.ok) throw result.error;
  if (!result.response.ok) {
    const bodyText = await result.response.text();
    let message = result.response.statusText || "Request failed";
    try {
      const parsed = JSON.parse(bodyText) as { error?: string; code?: string };
      if (parsed.error?.trim()) message = parsed.error;
      else if (parsed.code === "PAYLOAD_TOO_LARGE") message = "Photo upload too large — try lower camera resolution";
    } catch {
      if (bodyText.trim()) message = bodyText.slice(0, 200);
    }
    throw new Error(message);
  }
  if (result.response.status === 204) return undefined as T;
  return result.response.json() as Promise<T>;
}

export type DcmsPlanAddon = {
  id: number;
  planId: number;
  addonId: number;
  addonName: string;
  addonBasePrice: string;
  includedCleanings: number;
  includedWashes: number;
  extraPrice?: string | null;
  sortOrder: number;
};

export type DcmsPlan = {
  id: number;
  name: string;
  description?: string | null;
  price: string;
  includedCleanings: number;
  includedWashes: number;
  weeklyOffs: number;
  vehicleCategoryId?: number | null;
  seatCategoryId?: number | null;
  vehicleCategoryName?: string | null;
  seatCategoryName?: string | null;
  seatCount?: number | null;
  seatPricingTier?: "standard" | "large" | null;
  seatPricingTierLabel?: string | null;
  scopeVehicleLabel?: string | null;
  scopeSeatLabel?: string | null;
  addons?: DcmsPlanAddon[];
  showOnHomepage?: boolean;
  isActive: boolean;
  hasSubscriptions?: boolean;
  applicable?: boolean;
  inapplicableReason?: string | null;
};

export type CreatePlansResult = DcmsPlan | { plans: DcmsPlan[]; count: number };

export type DcmsSubscriptionRow = {
  subscription: {
    id: number;
    customerId: number;
    vehicleId: number;
    planId: number;
    startDate: string;
    allocatedCleanings: number;
    allocatedWashes: number;
    usedCleanings: number;
    usedWashes: number;
    remainingCleanings: number;
    remainingWashes: number;
    status: string;
  };
  planName: string;
  customerName: string;
  vehicleNumber: string;
  vehicleMake: string;
  vehicleModel: string;
};

export type DcmsVisitRow = {
  visit: {
    id: number;
    subscriptionId: number;
    vehicleId: number;
    staffId: number;
    visitType: string;
    photoUrl?: string | null;
    visitTime: string;
    status: string;
    latitude?: number | null;
    longitude?: number | null;
    rejectionReason?: string | null;
    ocrText?: string | null;
    ocrConfidence?: number | null;
    confirmedRegistration?: string | null;
  };
  staffName: string;
  vehicleNumber: string;
  customerName: string;
};

export type ServiceHistoryVisitCell = {
  gpsStatus?: "recorded" | "basement_fallback" | "missing";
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

export type DashboardStats = {
  activeSubscriptions: number;
  pendingVisits: number;
  completedVisits: number;
  renewalsDue: number;
  missedVisits: number;
  outstandingCount?: number;
  outstandingSubscriptions?: Array<{
    customerName: string;
    vehicleNumber: string;
    planName: string;
    pendingCleanings: number;
    missedCleanings: number;
  }>;
  completionPercentage: number;
  washConsumption: { used: number; allocated: number };
  staffProductivity: Array<{ staffId: number; staffName: string; completed: number; carNotAvailable?: number; rejected: number }>;
  todayOps?: {
    date: string;
    scheduled: number;
    completed: number;
    carNotAvailable: number;
    otherException: number;
    stillPending: number;
  };
  carNotAvailableVisits?: number;
  feedback?: {
    negativeFeedbackCount: number;
    pendingFeedback: number;
    feedbackRate: number;
  };
  renewalOps?: {
    renewalEligible: number;
    renewalDueSoon: number;
    outstandingVisits: number;
    outstandingWashes: number;
    pausedSubscriptions: number;
    inactiveSubscriptions: number;
    pendingPauseRequests: number;
  };
  staffPerformance?: {
    topPerformers: StaffPerformanceRow[];
    lowestPerformers: StaffPerformanceRow[];
  };
  fraud: {
    rejectedUploads: number;
    outsideRadiusAttempts: number;
    repeatedGpsMismatch: Array<{ staffId: number; staffName: string; count: number }>;
    suspiciousActivity: number;
  };
};

export type StaffPerformanceRow = {
  staffId: number;
  staffName: string;
  assignedVehicles: number;
  completedVisits: number;
  carNotAvailableVisits?: number;
  missedVisits: number;
  rejectedVisits: number;
  completionPercentage: number;
  customerComplaints: number;
  customerRating: number;
};

export function useDcmsDashboard(branchId?: number | null) {
  const qs = branchId ? `?branchId=${branchId}` : "";
  return useQuery({
    queryKey: ["dcms", "dashboard", branchId],
    queryFn: () => dcmsFetch<DashboardStats>(`/daily-cleaning/admin/dashboard${qs}`),
  });
}

export function useDcmsPlans(vehicleId?: number) {
  const params = new URLSearchParams();
  params.set("active", "true");
  if (vehicleId) {
    params.set("vehicleId", String(vehicleId));
  }
  const qs = params.toString() ? `?${params}` : "";
  return useQuery({
    queryKey: ["dcms", "plans", vehicleId],
    queryFn: () => dcmsFetch<DcmsPlan[]>(`/daily-cleaning/plans${qs}`),
  });
}

export function useDcmsSubscriptions(status?: string, branchId?: number | null) {
  const params = new URLSearchParams();
  if (status) params.set("status", status);
  if (branchId) params.set("branchId", String(branchId));
  const qs = params.toString() ? `?${params.toString()}` : "";
  return useQuery({
    queryKey: ["dcms", "subscriptions", status, branchId],
    queryFn: () => dcmsFetch<DcmsSubscriptionRow[]>(`/daily-cleaning/subscriptions${qs}`),
  });
}

export function useDcmsVisits(filters?: Record<string, string | number>) {
  const qs = filters ? "?" + new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString() : "";
  return useQuery({
    queryKey: ["dcms", "visits", filters],
    queryFn: () => dcmsFetch<DcmsVisitRow[]>(`/daily-cleaning/visits${qs}`),
  });
}

export function useDcmsServiceHistory(filters?: Record<string, string | number>) {
  const qs = filters ? "?" + new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString() : "";
  return useQuery({
    queryKey: ["dcms", "service-history", filters],
    queryFn: () => dcmsFetch<ServiceHistoryDay[]>(`/daily-cleaning/service-history${qs}`),
    enabled: !!filters,
  });
}

export function useDcmsSubscriptionMutations() {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["dcms"] });
  return {
    create: useMutation({
      mutationFn: (data: Record<string, unknown>) =>
        dcmsFetch("/daily-cleaning/subscriptions", { method: "POST", body: JSON.stringify(data) }),
      onSuccess: invalidate,
    }),
    renew: useMutation({
      mutationFn: (id: number) =>
        dcmsFetch(`/daily-cleaning/subscriptions/${id}/renew`, { method: "POST" }),
      onSuccess: invalidate,
    }),
    cancel: useMutation({
      mutationFn: ({ id, reason }: { id: number; reason?: string }) =>
        dcmsFetch(`/daily-cleaning/subscriptions/${id}/cancel`, {
          method: "POST",
          body: JSON.stringify({ reason }),
        }),
      onSuccess: invalidate,
    }),
  };
}

export function useExpiringSubscriptions(params?: { cityId?: number; societyId?: number; status?: string }) {
  const query = new URLSearchParams();
  if (params?.cityId) query.set("cityId", String(params.cityId));
  if (params?.societyId) query.set("societyId", String(params.societyId));
  if (params?.status) query.set("status", params.status);
  const qStr = query.toString() ? `?${query.toString()}` : "";
  return useQuery({
    queryKey: ["dcms", "subscriptions", "expiring", params],
    queryFn: () => dcmsFetch<{ data: any[]; total: number }>(`/daily-cleaning/subscriptions/expiring${qStr}`),
  });
}

export function useDcmsPlanMutations() {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["dcms"] });
  return {
    create: useMutation({
      mutationFn: (data: Record<string, unknown>) =>
        dcmsFetch<CreatePlansResult>("/daily-cleaning/plans", { method: "POST", body: JSON.stringify(data) }),
      onSuccess: invalidate,
    }),
    update: useMutation({
      mutationFn: ({ id, ...data }: Record<string, unknown> & { id: number }) =>
        dcmsFetch<DcmsPlan>(`/daily-cleaning/plans/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
      onSuccess: invalidate,
    }),
    remove: useMutation({
      mutationFn: (id: number) =>
        dcmsFetch(`/daily-cleaning/plans/${id}`, { method: "DELETE" }),
      onSuccess: invalidate,
    }),
  };
}

export function useVehicleSearch(registration: string, enabled: boolean) {
  return useQuery({
    queryKey: ["dcms", "vehicle-search", registration],
    queryFn: () => dcmsFetch<unknown>(`/daily-cleaning/vehicles/search?registration=${encodeURIComponent(registration)}`),
    enabled: enabled && registration.length >= 4,
  });
}

export function useRecognizePlate() {
  return useMutation({
    mutationFn: (data: { rawText: string; confidence: number }) =>
      dcmsFetch<{
        ocr: { rawText: string; extractedRegistration: string | null; normalizedRegistration: string | null; confidence: number };
        autoSelect: boolean;
        vehicle: unknown | null;
      }>("/daily-cleaning/plates/recognize", { method: "POST", body: JSON.stringify(data) }),
  });
}

export function useCompleteVisit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      dcmsStaffMutate("/daily-cleaning/visits/complete", data, "Daily clean visit"),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dcms"] }),
  });
}

export function useRecordCarNotAvailable() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: Record<string, unknown>) =>
      dcmsStaffMutate("/daily-cleaning/visits/car-not-available", data, "Car not available"),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dcms"] }),
  });
}

export function useCustomerDcmsDashboard(enabled = true) {
  return useQuery({
    queryKey: ["dcms", "customer", "dashboard"],
    queryFn: () => dcmsFetch<{ subscriptions: unknown[]; stats: Record<string, unknown> | null }>("/daily-cleaning/customer/dashboard"),
    enabled,
    retry: false,
  });
}

export function useCustomerDcmsVisits(filters?: Record<string, string | number>) {
  const qs = filters ? "?" + new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString() : "";
  return useQuery({
    queryKey: ["dcms", "customer", "visits", filters],
    queryFn: () => dcmsFetch<DcmsVisitRow[]>(`/daily-cleaning/customer/visits${qs}`),
  });
}

export function useCustomerDcmsGallery(filters?: Record<string, string | number>) {
  const qs = filters ? "?" + new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString() : "";
  return useQuery({
    queryKey: ["dcms", "customer", "gallery", filters],
    queryFn: () => dcmsFetch<DcmsVisitRow[]>(`/daily-cleaning/customer/gallery${qs}`),
  });
}

export function useStaffDailyRoute(date?: string, opts?: { enabled?: boolean }) {
  const qs = date ? `?date=${encodeURIComponent(date)}` : "";
  return useQuery({
    queryKey: ["dcms", "staff", "daily-route", date ?? "today"],
    queryFn: () => dcmsFetch<{ date: string; stops: unknown[] }>(`/daily-cleaning/staff/daily-route${qs}`),
    enabled: opts?.enabled ?? true,
    staleTime: 15_000,
    refetchInterval: 30_000,
    refetchOnWindowFocus: true,
  });
}

export function useDcmsWashes(filters?: Record<string, string | number>) {
  const qs = filters ? "?" + new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString() : "";
  return useQuery({
    queryKey: ["dcms", "washes", filters],
    queryFn: () => dcmsFetch<DcmsVisitRow[]>(`/daily-cleaning/washes${qs}`),
  });
}

export function useCustomerDcmsWashes() {
  return useQuery({
    queryKey: ["dcms", "customer", "washes"],
    queryFn: () => dcmsFetch<DcmsVisitRow[]>("/daily-cleaning/customer/washes"),
  });
}

export function useStaffPerformance(branchId?: number | null) {
  const qs = branchId ? `?branchId=${branchId}` : "";
  return useQuery({
    queryKey: ["dcms", "staff-performance", branchId],
    queryFn: () => dcmsFetch<{ staff: StaffPerformanceRow[]; topPerformers: StaffPerformanceRow[]; lowestPerformers: StaffPerformanceRow[] }>(
      `/daily-cleaning/admin/staff-performance${qs}`,
    ),
  });
}

export function usePendingFeedback() {
  return useQuery({
    queryKey: ["dcms", "customer", "pending-feedback"],
    queryFn: () => dcmsFetch<Array<{ visit: { id: number; visitTime: string }; vehicleId: number }>>(
      "/daily-cleaning/customer/pending-feedback",
    ),
  });
}

export function useSubmitVisitFeedback() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: { visitId: number; rating: "yes" | "no"; comment?: string }) =>
      dcmsFetch("/daily-cleaning/customer/feedback", { method: "POST", body: JSON.stringify(data) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dcms"] });
    },
  });
}

export function usePauseMutations() {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["dcms"] });
  return {
    pause: useMutation({
      mutationFn: ({ id, ...data }: { id: number; pauseStartDate: string; pauseEndDate: string; pauseReason?: string }) =>
        dcmsFetch(`/daily-cleaning/subscriptions/${id}/pause`, { method: "POST", body: JSON.stringify(data) }),
      onSuccess: invalidate,
    }),
    resume: useMutation({
      mutationFn: (id: number) =>
        dcmsFetch(`/daily-cleaning/subscriptions/${id}/resume`, { method: "POST" }),
      onSuccess: invalidate,
    }),
    requestPause: useMutation({
      mutationFn: (data: { subscriptionId: number; pauseStartDate: string; pauseEndDate: string; pauseReason?: string }) =>
        dcmsFetch("/daily-cleaning/customer/pause-request", { method: "POST", body: JSON.stringify(data) }),
      onSuccess: invalidate,
    }),
    approvePause: useMutation({
      mutationFn: (historyId: number) =>
        dcmsFetch(`/daily-cleaning/pause-requests/${historyId}/approve`, { method: "POST" }),
      onSuccess: invalidate,
    }),
  };
}

// ─── Daily Cleaning Dedicated Assignments API ────────────────────────────

export type MonthlyCleanerSubscription = {
  subscriptionId: number;
  customerId: number;
  customerName: string;
  customerPhone: string | null;
  vehicleId: number;
  vehicleNumber: string;
  vehicleMake: string;
  vehicleModel: string;
  vehicleColor: string | null;
  societyId: number | null;
  societyName: string | null;
  towerName: string | null;
  parkingLevel: string | null;
  parkingBay: string | null;
  planName: string;
  startDate: string;
  status: string;
  allocatedCleanings: number;
  usedCleanings: number;
  remainingCleanings: number;
  allocatedWashes: number;
  remainingWashes: number;
  assignedCleaner: {
    assignmentId: number;
    staffId: number;
    staffName: string;
    staffPhone: string | null;
    assignedAt: string;
    routeOrder: number;
  } | null;
};

export type DcmsPackageWash = {
  subscriptionId: number;
  customerId: number;
  customerName: string;
  customerPhone: string | null;
  vehicleId: number;
  vehicleNumber: string;
  vehicleMake: string;
  vehicleModel: string;
  vehicleColor: string | null;
  societyName: string | null;
  towerName: string | null;
  parkingLevel: string | null;
  parkingBay: string | null;
  planName: string;
  allocatedWashes: number;
  usedWashes: number;
  remainingWashes: number;
  lastWashDate: string | null;
  scheduledWash: {
    executionId: number;
    scheduledDate: string;
    scheduledTime: string | null;
    staffId: number;
    staffName: string;
    staffPhone: string | null;
    status: string;
    notes: string | null;
  } | null;
  status: string;
};

export type DcmsStaffOption = {
  id: number;
  name: string;
  phone: string | null;
  cityId: number | null;
  branchId: number | null;
  operationalRoles: string[];
  isCleaner: boolean;
  isWasher: boolean;
};

export function useDcmsMonthlyAssignments(filters?: {
  cityId?: number;
  branchId?: number;
  societyId?: number;
  unassignedOnly?: boolean;
  search?: string;
}) {
  const params = new URLSearchParams();
  if (filters?.cityId) params.set("cityId", String(filters.cityId));
  if (filters?.branchId) params.set("branchId", String(filters.branchId));
  if (filters?.societyId) params.set("societyId", String(filters.societyId));
  if (filters?.unassignedOnly) params.set("unassignedOnly", "true");
  if (filters?.search) params.set("search", filters.search);
  const qs = params.toString() ? `?${params.toString()}` : "";

  return useQuery({
    queryKey: ["dcms", "assignments", "monthly", filters],
    queryFn: () => dcmsFetch<MonthlyCleanerSubscription[]>(`/daily-cleaning/assignments/monthly${qs}`),
  });
}

export function useAssignMonthlyCleaner() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      subscriptionId: number;
      staffId: number;
      reason?: string;
      notes?: string;
      routeOrder?: number;
    }) =>
      dcmsFetch<{ ok: boolean; assignment: unknown }>("/daily-cleaning/assignments/monthly/assign", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dcms"] });
      qc.invalidateQueries({ queryKey: ["assignments"] });
    },
  });
}

export function useDcmsPackageWashes(filters?: {
  subscriptionId?: number;
  societyId?: number;
  hasRemainingWashes?: boolean;
  scheduledDate?: string;
  cityId?: number;
  branchId?: number;
  search?: string;
}) {
  const params = new URLSearchParams();
  if (filters?.subscriptionId) params.set("subscriptionId", String(filters.subscriptionId));
  if (filters?.societyId) params.set("societyId", String(filters.societyId));
  if (filters?.hasRemainingWashes) params.set("hasRemainingWashes", "true");
  if (filters?.scheduledDate) params.set("scheduledDate", filters.scheduledDate);
  if (filters?.cityId) params.set("cityId", String(filters.cityId));
  if (filters?.branchId) params.set("branchId", String(filters.branchId));
  if (filters?.search) params.set("search", filters.search);
  const qs = params.toString() ? `?${params.toString()}` : "";

  return useQuery({
    queryKey: ["dcms", "assignments", "washes", filters],
    queryFn: () => dcmsFetch<DcmsPackageWash[]>(`/daily-cleaning/assignments/washes${qs}`),
  });
}

export function useAssignPackageWash() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (data: {
      subscriptionId: number;
      staffId: number;
      scheduledDate: string;
      scheduledTime?: string;
      notes?: string;
    }) =>
      dcmsFetch<{ ok: boolean; executionId: number; assignmentId: number }>("/daily-cleaning/assignments/washes/assign", {
        method: "POST",
        body: JSON.stringify(data),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["dcms"] });
      qc.invalidateQueries({ queryKey: ["assignments"] });
      qc.invalidateQueries({ queryKey: ["executions"] });
    },
  });
}

export function useDcmsStaffOptions(filters?: { cityId?: number; branchId?: number }) {
  const params = new URLSearchParams();
  if (filters?.cityId) params.set("cityId", String(filters.cityId));
  if (filters?.branchId) params.set("branchId", String(filters.branchId));
  const qs = params.toString() ? `?${params.toString()}` : "";

  return useQuery({
    queryKey: ["dcms", "staff-options", filters],
    queryFn: () => dcmsFetch<DcmsStaffOption[]>(`/daily-cleaning/assignments/staff-options${qs}`),
  });
}

export { dcmsFetch };
