import { useState, useEffect } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import AdminLayout from "@/components/layout/AdminLayout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { SearchableCombobox } from "@/components/ui/searchable-combobox";
import { ContextHelp } from "@/components/ui/context-help";
import { useAppStore } from "@/lib/store";
import {
  Plus,
  MapPin,
  Users,
  Building2,
  ShieldAlert,
  CheckCircle2,
  AlertTriangle,
  Pencil,
  CheckCircle,
  XCircle,
  Activity,
  Calendar,
  Clock,
  ArrowRight,
  TrendingUp,
  UserPlus,
  Trash2,
  Shield,
  History,
  Lock,
  BookOpen,
  ArrowUpRight,
  HelpCircle,
  Loader2,
} from "lucide-react";
import { PhoneInput } from "@/components/ui/phone-input";
import { useMasterList, type City } from "@/features/master-data/api";
import { BranchSetupGuidelinesModal } from "@/components/admin/BranchSetupGuidelinesModal";
import { MaterialSymbol } from "@/lib/design-system/MaterialSymbol";
import { openAdminIntelligencePlaybook } from "@/components/admin/intelligence";

type BranchAssignmentItem = {
  id: number;
  userId: number;
  userName: string | null;
  userPhone: string | null;
  branchId: number;
  branchName: string | null;
  assignmentRole: string;
  isActive: boolean;
  assignedBy: number;
  assignedAt: string;
  effectiveFrom: string;
  effectiveUntil: string | null;
  revokedAt: string | null;
};

type BranchItem = {
  id: number;
  name: string;
  code: string | null;
  city: string;
  cityId: number | null;
  cityName: string | null;
  address: string | null;
  officeLatitude: number | null;
  officeLongitude: number | null;
  officeGeofenceRadiusMeters: number;
  phone: string | null;
  managerName: string | null;
  companyId: number | null;
  franchiseeId: number | null;
  franchiseeName: string | null;
  legalEntityId: number | null;
  legalEntityName: string | null;
  isCompanyOperated: boolean;
  status: string;
  serviceAvailability: string[] | null;
  operationalNotes: string | null;
  isActive: boolean;
  createdAt: string;
  customerCount: number;
  staffCount: number;
  activeSubscriptionsCount: number;
};

type BranchReadinessReport = {
  branchId: number;
  branchName: string;
  isReady: boolean;
  score: number;
  status: string;
  isCompanyOperated: boolean;
  checklist: Array<{
    key: string;
    label: string;
    passed: boolean;
    message: string;
    critical: boolean;
    actionKey?: "edit_branch" | "goto_cities" | "assign_staff" | "assign_manager" | "configure_services" | "goto_zones" | "goto_franchisees";
    actionLabel?: string;
    actionHref?: string;
  }>;
  missingPrerequisites: string[];
};

type BranchOperationsDashboard = {
  branch: {
    id: number;
    name: string;
    code: string | null;
    city: string;
    cityName: string;
    isCompanyOperated: boolean;
    franchiseeName: string | null;
    status: string;
    isActive: boolean;
  };
  metrics: {
    activeSubscriptions: number;
    todayAssigned: number;
    todayCompleted: number;
    todayPending: number;
    todayCna: number;
    todayMissed: number;
    completionRate: number;
    openExceptionsCount: number;
    renewalsDueCount: number;
    invoicedRevenue: number;
    collectedRevenue: number;
    outstandingDues: number;
    collectionEfficiency: number;
  };
  cleaners: Array<{
    staffId: number;
    staffName: string;
    assignedVisits: number;
    completedVisits: number;
    cnaVisits: number;
    completionRate: number;
  }>;
  prioritizedActions: Array<{
    id: string;
    priority: "high" | "medium" | "low";
    category: string;
    title: string;
    description: string;
    actionUrl: string;
    count?: number;
  }>;
};

type BranchForm = {
  name: string;
  code: string;
  city: string;
  cityId: string;
  address: string;
  officeLatitude: string;
  officeLongitude: string;
  officeGeofenceRadiusMeters: string;
  phone: string;
  managerName: string;
  isCompanyOperated: boolean;
  franchiseeId: string;
  legalEntityId: string;
  operationalNotes: string;
  isActive: boolean;
};

const emptyForm = (): BranchForm => ({
  name: "",
  code: "",
  city: "",
  cityId: "",
  address: "",
  officeLatitude: "",
  officeLongitude: "",
  officeGeofenceRadiusMeters: "150",
  phone: "",
  managerName: "",
  isCompanyOperated: true,
  franchiseeId: "",
  legalEntityId: "",
  operationalNotes: "",
  isActive: true,
});

async function fetchBranches(cityId?: string): Promise<BranchItem[]> {
  const url = new URL("/api/branches", window.location.origin);
  if (cityId && cityId !== "all") url.searchParams.set("cityId", cityId);
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error("Failed to load branches");
  return res.json();
}

async function fetchLegalEntities(): Promise<Array<{ id: number; name: string; code: string }>> {
  const res = await fetch("/api/legal-entities", { credentials: "include" });
  if (!res.ok) return [];
  const body = await res.json();
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.legalEntities)) return body.legalEntities;
  return [];
}

async function fetchFranchisees(): Promise<Array<{ id: number; name: string }>> {
  const res = await fetch("/api/franchisees", { credentials: "include" });
  if (!res.ok) return [];
  return res.json();
}

export default function BranchesPage() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const [selectedCityId, setSelectedCityId] = useState<string>("all");
  const activeCityId = useAppStore((s) => s.activeCityId);

  useEffect(() => {
    if (activeCityId && selectedCityId === "all") {
      setSelectedCityId(String(activeCityId));
    }
  }, [activeCityId]);

  const citiesQuery = useMasterList<City>("cities");
  const legalEntitiesQuery = useQuery({ queryKey: ["legal-entities"], queryFn: fetchLegalEntities });
  const franchiseesQuery = useQuery({ queryKey: ["franchisees"], queryFn: fetchFranchisees });
  const legalEntitiesList = Array.isArray(legalEntitiesQuery.data) ? legalEntitiesQuery.data : [];

  const { data: branches = [], isLoading } = useQuery({
    queryKey: ["branches", selectedCityId],
    queryFn: () => fetchBranches(selectedCityId),
  });

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState<BranchForm>(emptyForm());
  const [createPhoneError, setCreatePhoneError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [editingBranch, setEditingBranch] = useState<BranchItem | null>(null);
  const [editForm, setEditForm] = useState<BranchForm>(emptyForm());
  const [editPhoneError, setEditPhoneError] = useState<string | null>(null);

  const [suspendModal, setSuspendModal] = useState<BranchItem | null>(null);
  const [suspendReason, setSuspendReason] = useState("");

  // Readiness Checklist Dialog
  const [readinessModal, setReadinessModal] = useState<BranchItem | null>(null);
  const [readinessData, setReadinessData] = useState<BranchReadinessReport | null>(null);
  const [readinessLoading, setReadinessLoading] = useState(false);

  // Operations Hub Dialog
  const [opsHubModal, setOpsHubModal] = useState<BranchItem | null>(null);
  const [opsHubData, setOpsHubData] = useState<BranchOperationsDashboard | null>(null);
  const [opsHubLoading, setOpsHubLoading] = useState(false);

  // Setup Guidelines Modal
  const [showGuidelines, setShowGuidelines] = useState(false);

  // Branch Governance / Assignments Dialog
  const [assignmentsModal, setAssignmentsModal] = useState<BranchItem | null>(null);
  const [assignmentsList, setAssignmentsList] = useState<BranchAssignmentItem[]>([]);
  const [assignmentsLoading, setAssignmentsLoading] = useState(false);
  const [candidateUsers, setCandidateUsers] = useState<Array<{ id: number; name: string; phone: string; role: string }>>([]);
  const [newAssignUserId, setNewAssignUserId] = useState<string>("");
  const [newAssignRole, setNewAssignRole] = useState<string>("branch_manager");
  const [replaceReason, setReplaceReason] = useState<string>("");

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["branches"] });
    qc.invalidateQueries({ queryKey: ["analytics"] });
  };

  const openEdit = (b: BranchItem) => {
    setEditingBranch(b);
    setEditForm({
      name: b.name,
      code: b.code || "",
      city: b.city,
      cityId: b.cityId ? String(b.cityId) : "",
      address: b.address || "",
      officeLatitude: b.officeLatitude == null ? "" : String(b.officeLatitude),
      officeLongitude: b.officeLongitude == null ? "" : String(b.officeLongitude),
      officeGeofenceRadiusMeters: String(b.officeGeofenceRadiusMeters ?? 150),
      phone: b.phone || "",
      managerName: b.managerName || "",
      isCompanyOperated: b.isCompanyOperated,
      franchiseeId: b.franchiseeId ? String(b.franchiseeId) : "",
      legalEntityId: b.legalEntityId ? String(b.legalEntityId) : "",
      operationalNotes: b.operationalNotes || "",
      isActive: b.isActive,
    });
  };

  const openAssignments = async (b: BranchItem) => {
    setAssignmentsModal(b);
    setAssignmentsLoading(true);
    try {
      const [assignmentsRes, candidatesRes] = await Promise.all([
        fetch(`/api/branches/${b.id}/assignments`, { credentials: "include" }),
        fetch("/api/branch-assignments/candidate-users", { credentials: "include" }),
      ]);
      if (assignmentsRes.ok) {
        const data = await assignmentsRes.json();
        setAssignmentsList(data);
      }
      if (candidatesRes.ok) {
        const cData = await candidatesRes.json();
        setCandidateUsers(cData);
      }
    } catch (err: any) {
      toast({ title: "Failed to load assignments", description: err.message, variant: "destructive" });
    } finally {
      setAssignmentsLoading(false);
    }
  };

  const handleAssignOrReplace = async (isReplace = false) => {
    if (!assignmentsModal || !newAssignUserId) {
      toast({ title: "Please select a user to assign", variant: "destructive" });
      return;
    }
    try {
      const url = isReplace
        ? `/api/branches/${assignmentsModal.id}/replace-manager`
        : `/api/branches/${assignmentsModal.id}/assignments`;
      const payload = isReplace
        ? { newUserId: parseInt(newAssignUserId, 10), reason: replaceReason }
        : { userId: parseInt(newAssignUserId, 10), assignmentRole: newAssignRole };

      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Assignment failed");
      }
      toast({ title: isReplace ? "Branch manager replaced successfully" : "User assigned successfully" });
      setNewAssignUserId("");
      setReplaceReason("");
      const updated = await fetch(`/api/branches/${assignmentsModal.id}/assignments`, { credentials: "include" });
      if (updated.ok) setAssignmentsList(await updated.json());
      invalidate();
    } catch (err: any) {
      toast({ title: "Operation failed", description: err.message, variant: "destructive" });
    }
  };

  const handleRevokeAssignment = async (assignmentId: number) => {
    if (!assignmentsModal) return;
    try {
      const res = await fetch(`/api/branches/${assignmentsModal.id}/assignments/${assignmentId}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Revocation failed");
      }
      toast({ title: "Assignment revoked successfully" });
      const updated = await fetch(`/api/branches/${assignmentsModal.id}/assignments`, { credentials: "include" });
      if (updated.ok) setAssignmentsList(await updated.json());
      invalidate();
    } catch (err: any) {
      toast({ title: "Revocation failed", description: err.message, variant: "destructive" });
    }
  };

  const openReadiness = async (b: BranchItem) => {
    setReadinessModal(b);
    setReadinessLoading(true);
    try {
      const res = await fetch(`/api/branches/${b.id}/readiness`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load readiness report");
      const data = await res.json();
      setReadinessData(data);
    } catch (err: any) {
      toast({ title: "Failed to load checklist", description: err.message, variant: "destructive" });
    } finally {
      setReadinessLoading(false);
    }
  };

  const openOpsHub = async (b: BranchItem) => {
    setOpsHubModal(b);
    setOpsHubLoading(true);
    try {
      const res = await fetch(`/api/branches/${b.id}/operations-hub`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load operations dashboard");
      const data = await res.json();
      setOpsHubData(data);
    } catch (err: any) {
      toast({ title: "Failed to load operations hub", description: err.message, variant: "destructive" });
    } finally {
      setOpsHubLoading(false);
    }
  };

  const handleCreate = async () => {
    if (!createForm.name || !createForm.city) {
      toast({ title: "Branch name and city are required", variant: "destructive" });
      return;
    }
    if (createPhoneError) {
      toast({ title: "Invalid Phone Number", description: createPhoneError, variant: "destructive" });
      return;
    }
    setIsSubmitting(true);
    try {
      const res = await fetch("/api/branches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          name: createForm.name.trim(),
          code: createForm.code.trim() || undefined,
          city: createForm.city.trim(),
          cityId: createForm.cityId ? parseInt(createForm.cityId) : undefined,
          address: createForm.address.trim() || undefined,
          phone: createForm.phone.trim() || undefined,
          managerName: createForm.managerName.trim() || undefined,
          isCompanyOperated: createForm.isCompanyOperated,
          franchiseeId: createForm.franchiseeId ? parseInt(createForm.franchiseeId) : undefined,
          legalEntityId: createForm.legalEntityId ? parseInt(createForm.legalEntityId) : undefined,
          operationalNotes: createForm.operationalNotes.trim() || undefined,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to create branch");
      }
      invalidate();
      setCreateOpen(false);
      setCreateForm(emptyForm());
      toast({ title: "Branch created successfully" });
    } catch (err: any) {
      toast({ title: "Failed to create branch", description: err.message, variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUpdate = async () => {
    if (!editingBranch) return;
    const lat = editForm.officeLatitude.trim();
    const lng = editForm.officeLongitude.trim();
    const radius = Number(editForm.officeGeofenceRadiusMeters);
    if (Boolean(lat) !== Boolean(lng) ||
        (lat !== "" && (!Number.isFinite(Number(lat)) || Number(lat) < -90 || Number(lat) > 90)) ||
        (lng !== "" && (!Number.isFinite(Number(lng)) || Number(lng) < -180 || Number(lng) > 180)) ||
        !Number.isInteger(radius) || radius < 25 || radius > 1000) {
      toast({ title: "Invalid office location", description: "Enter both valid GPS coordinates and a 25–1000m radius.", variant: "destructive" });
      return;
    }
    try {
      const res = await fetch(`/api/branches/${editingBranch.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          name: editForm.name.trim(),
          code: editForm.code.trim() || undefined,
          city: editForm.city.trim(),
          cityId: editForm.cityId ? parseInt(editForm.cityId) : null,
          address: editForm.address.trim() || undefined,
          officeLatitude: lat === "" ? null : Number(lat),
          officeLongitude: lng === "" ? null : Number(lng),
          officeGeofenceRadiusMeters: radius,
          phone: editForm.phone.trim() || undefined,
          managerName: editForm.managerName.trim() || undefined,
          isCompanyOperated: editForm.isCompanyOperated,
          franchiseeId: editForm.franchiseeId ? parseInt(editForm.franchiseeId) : null,
          legalEntityId: editForm.legalEntityId ? parseInt(editForm.legalEntityId) : null,
          operationalNotes: editForm.operationalNotes.trim() || undefined,
          isActive: editForm.isActive,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to update branch");
      }
      invalidate();
      setEditingBranch(null);
      toast({ title: "Branch updated successfully" });
    } catch (err: any) {
      toast({ title: "Failed to update branch", description: err.message, variant: "destructive" });
    }
  };

  const handleSuspend = async () => {
    if (!suspendModal || !suspendReason.trim()) {
      toast({ title: "Please provide a suspension reason", variant: "destructive" });
      return;
    }
    try {
      const res = await fetch(`/api/branches/${suspendModal.id}/suspend`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ reason: suspendReason.trim() }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Failed to suspend branch");
      }
      invalidate();
      setSuspendModal(null);
      setSuspendReason("");
      toast({ title: "Branch suspended", description: "All active staff sessions revoked" });
    } catch (err: any) {
      toast({ title: "Suspension failed", description: err.message, variant: "destructive" });
    }
  };

  const handleActivate = async (branchId: number, force = false) => {
    try {
      const res = await fetch(`/api/branches/${branchId}/activate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ force }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        // If failed because not ready, automatically open readiness modal
        const target = branches.find((b) => b.id === branchId);
        if (target) openReadiness(target);
        throw new Error(body.error || "Failed to activate branch");
      }
      invalidate();
      setReadinessModal(null);
      toast({ title: "Branch activated successfully" });
    } catch (err: any) {
      toast({ title: "Activation blocked", description: err.message, variant: "destructive" });
    }
  };

  return (
    <AdminLayout>
      <div className="p-6 space-y-6 max-w-7xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Building2 className="h-6 w-6 text-primary" />
              <h1 className="font-display font-bold text-2xl flex items-center gap-2">
                <span>Branches & Service Hubs</span>
                <ContextHelp
                  title="Operating Hub & Franchise Architecture"
                  description="Physical service centers and franchisee hubs. Central Superadmins oversee all branches, whereas Company Branch Admins and Franchise Partners are scoped strictly to authorized branch IDs."
                  guidance="Branches must pass the 10-point Readiness Checklist (profile, manager, legal entity, operating model, staff allocation) before public activation."
                  technicalDetails={[
                    { label: "Entity Table", value: "branches" },
                    { label: "Operating Models", value: "COCO (Company) vs FOFO (Franchise)" },
                    { label: "Scope Isolation", value: "Strict HTTP 403 on Cross-Branch Access" }
                  ]}
                  size="sm"
                />
              </h1>
            </div>
            <p className="text-muted-foreground text-sm mt-0.5">
              Company-Operated (COCO) and Franchise-Operated (FOFO) service centers across cities.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => openAdminIntelligencePlaybook("branch_creation")}
              data-testid="branch-playbook-sop-btn"
              className="h-9 border-primary/30 text-primary hover:bg-primary/5 text-xs font-semibold gap-1.5"
            >
              <MaterialSymbol name="psychology" size={16} />
              <span>Branch SOP Guide</span>
            </Button>
            <Button
              variant="outline"
              onClick={() => setShowGuidelines(true)}
              className="h-9 border-primary/30 text-primary hover:bg-primary/5 text-xs font-semibold gap-1.5"
            >
              <BookOpen size={14} /> Setup Guidelines (SOP)
            </Button>
            <div className="w-48">
              <SearchableCombobox
                items={(citiesQuery.data || []).map((c) => ({ value: String(c.id), label: c.name }))}
                value={selectedCityId}
                onValueChange={setSelectedCityId}
                allOptionLabel="All Cities"
                placeholder="Filter by city..."
                searchPlaceholder="Search city name..."
                emptyText="No cities found"
                testId="filter-branches-city"
              />
            </div>
            <Button onClick={() => setCreateOpen(true)} className="h-9">
              <Plus size={15} className="mr-1.5" /> Add Branch
            </Button>
          </div>
        </div>

        {/* Branch Cards Grid */}
        {isLoading ? (
          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
            {[1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-52 w-full rounded-2xl" />
            ))}
          </div>
        ) : branches.length === 0 ? (
          <div className="p-12 text-center border rounded-2xl bg-card text-muted-foreground">
            No branches found for the selected city.
          </div>
        ) : (
          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
            {branches.map((b) => (
              <div
                key={b.id}
                className={`bg-card border rounded-2xl p-5 shadow-xs space-y-4 flex flex-col justify-between ${
                  b.status === "suspended" ? "border-rose-400 bg-rose-50/10" : ""
                }`}
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="font-semibold text-base text-foreground">{b.name}</h3>
                        <Badge
                          variant={b.isCompanyOperated ? "secondary" : "outline"}
                          className="text-xs"
                        >
                          {b.isCompanyOperated ? "COCO" : "FOFO Franchise"}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        {b.cityName || b.city} • Code: {b.code || `BR-${b.id}`}
                      </p>
                    </div>
                    <Badge
                      variant={
                        b.status === "suspended"
                          ? "destructive"
                          : b.status === "onboarding"
                          ? "outline"
                          : b.isActive
                          ? "default"
                          : "secondary"
                      }
                      className="text-xs shrink-0 capitalize"
                    >
                      {b.status}
                    </Badge>
                  </div>

                  <div className="space-y-1 text-xs text-muted-foreground">
                    {b.address && (
                      <p className="truncate">
                        <MapPin className="inline h-3 w-3 mr-1" />
                        {b.address}
                      </p>
                    )}
                    {b.managerName && (
                      <p>
                        Manager: <strong className="text-foreground">{b.managerName}</strong>
                      </p>
                    )}
                    {b.phone && <p>Phone: {b.phone}</p>}
                    {b.legalEntityName && (
                      <p className="text-primary font-medium">Billing Entity: {b.legalEntityName}</p>
                    )}
                    {!b.isCompanyOperated && b.franchiseeName && (
                      <p className="text-amber-600 font-medium">Franchise Partner: {b.franchiseeName}</p>
                    )}
                  </div>
                </div>

                <div className="pt-3 border-t space-y-3">
                  <div className="grid grid-cols-3 gap-2 text-center text-xs py-1 bg-muted/40 rounded-lg">
                    <div>
                      <p className="text-muted-foreground">Active DCC</p>
                      <p className="font-bold text-foreground mt-0.5">{b.activeSubscriptionsCount}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Customers</p>
                      <p className="font-bold text-foreground mt-0.5">{b.customerCount}</p>
                    </div>
                    <div>
                      <p className="text-muted-foreground">Staff</p>
                      <p className="font-bold text-foreground mt-0.5">{b.staffCount}</p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-1.5 flex-wrap pt-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-xs h-8 text-primary px-2"
                      onClick={() => openOpsHub(b)}
                    >
                      <Activity className="h-3.5 w-3.5 mr-1" /> Ops Hub
                    </Button>

                    <div className="flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs h-8 px-2"
                        onClick={() => openAssignments(b)}
                        title="Manage Branch Manager & Staff Assignments"
                      >
                        <Users className="h-3 w-3 mr-1" /> Assignments
                      </Button>

                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs h-8 px-2"
                        onClick={() => openReadiness(b)}
                        title="Check setup prerequisites"
                      >
                        Checklist
                      </Button>

                      <Button
                        size="sm"
                        variant="outline"
                        className="text-xs h-8 px-2"
                        onClick={() => openEdit(b)}
                        title="Edit Branch"
                      >
                        <Pencil className="h-3 w-3" />
                      </Button>

                      {b.status !== "active" ? (
                        <Button
                          size="sm"
                          variant="default"
                          className="text-xs h-8 bg-emerald-600 hover:bg-emerald-700 px-2"
                          onClick={() => handleActivate(b.id)}
                        >
                          <CheckCircle2 className="h-3 w-3 mr-1" /> Activate
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          className="text-xs h-8 text-rose-600 hover:bg-rose-50 px-2"
                          onClick={() => {
                            setSuspendModal(b);
                            setSuspendReason("");
                          }}
                        >
                          <ShieldAlert className="h-3 w-3 mr-1" /> Suspend
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Branch Operations Command Center Dialog */}
        <Dialog open={opsHubModal != null} onOpenChange={(open) => !open && setOpsHubModal(null)}>
          <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <div className="flex items-center justify-between pr-4">
                <DialogTitle className="flex items-center gap-2">
                  <Activity className="h-5 w-5 text-primary" />
                  {opsHubModal?.name} — Operations Command Center
                </DialogTitle>
                <Badge variant={opsHubModal?.isCompanyOperated ? "secondary" : "outline"} className="text-xs">
                  {opsHubModal?.isCompanyOperated ? "COCO" : "FOFO"}
                </Badge>
              </div>
              <DialogDescription>
                Live operational status, cleaner workload, and prioritized branch actions.
              </DialogDescription>
            </DialogHeader>

            {opsHubLoading ? (
              <div className="py-12 text-center text-sm text-muted-foreground">Loading operations telemetry…</div>
            ) : opsHubData ? (
              <div className="space-y-4 pt-2">
                {/* Metrics 4-Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
                  <div className="p-3 bg-muted/40 rounded-xl border">
                    <p className="text-[11px] text-muted-foreground uppercase font-semibold">Active DCC</p>
                    <p className="font-display font-bold text-xl text-foreground mt-1">
                      {opsHubData.metrics.activeSubscriptions}
                    </p>
                  </div>
                  <div className="p-3 bg-green-500/10 rounded-xl border border-green-500/20">
                    <p className="text-[11px] text-green-600 uppercase font-semibold">Completed Today</p>
                    <p className="font-display font-bold text-xl text-green-600 mt-1">
                      {opsHubData.metrics.todayCompleted}
                      <span className="text-xs font-normal text-muted-foreground ml-1">
                        ({opsHubData.metrics.completionRate}%)
                      </span>
                    </p>
                  </div>
                  <div className="p-3 bg-amber-500/10 rounded-xl border border-amber-500/20">
                    <p className="text-[11px] text-amber-600 uppercase font-semibold">CNA Visits</p>
                    <p className="font-display font-bold text-xl text-amber-600 mt-1">
                      {opsHubData.metrics.todayCna}
                    </p>
                  </div>
                  <div className="p-3 bg-primary/10 rounded-xl border border-primary/20">
                    <p className="text-[11px] text-primary uppercase font-semibold">Pending Cleanings</p>
                    <p className="font-display font-bold text-xl text-primary mt-1">
                      {opsHubData.metrics.todayPending}
                    </p>
                  </div>
                </div>

                {/* Prioritized Actions Queue */}
                {opsHubData.prioritizedActions.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase text-muted-foreground">
                      Prioritized Operations Actions
                    </h4>
                    <div className="space-y-2">
                      {opsHubData.prioritizedActions.map((action) => (
                        <div
                          key={action.id}
                          className={`p-3 rounded-xl border flex items-center justify-between gap-3 text-xs ${
                            action.priority === "high"
                              ? "bg-rose-500/10 border-rose-500/30 text-rose-700"
                              : action.priority === "medium"
                              ? "bg-amber-500/10 border-amber-500/30 text-amber-700"
                              : "bg-muted/40 border-border text-foreground"
                          }`}
                        >
                          <div>
                            <p className="font-semibold">{action.title}</p>
                            <p className="text-[11px] opacity-90 mt-0.5">{action.description}</p>
                          </div>
                          <Button size="sm" variant="outline" className="text-xs h-7 shrink-0" asChild>
                            <a href={action.actionUrl}>Resolve</a>
                          </Button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Cleaners on Duty */}
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase text-muted-foreground">Cleaners on Duty</h4>
                  {opsHubData.cleaners.length === 0 ? (
                    <p className="text-xs text-muted-foreground italic">No active cleaners assigned to this branch.</p>
                  ) : (
                    <div className="divide-y divide-border border rounded-xl overflow-hidden text-xs">
                      <div className="grid grid-cols-12 bg-muted/50 p-2.5 font-semibold text-muted-foreground">
                        <span className="col-span-5">Cleaner Name</span>
                        <span className="col-span-3 text-center">Assigned Visits</span>
                        <span className="col-span-2 text-right">Done</span>
                        <span className="col-span-2 text-right">CNA</span>
                      </div>
                      {opsHubData.cleaners.map((c) => (
                        <div key={c.staffId} className="grid grid-cols-12 p-2.5 items-center">
                          <span className="col-span-5 font-medium">{c.staffName}</span>
                          <span className="col-span-3 text-center text-muted-foreground">{c.assignedVisits}</span>
                          <span className="col-span-2 text-right text-green-600 font-semibold">{c.completedVisits}</span>
                          <span className="col-span-2 text-right text-amber-600 font-semibold">{c.cnaVisits}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Financial Summary */}
                <div className="grid grid-cols-3 gap-2 p-3 bg-muted/20 border rounded-xl text-center text-xs">
                  <div>
                    <p className="text-muted-foreground">Invoiced</p>
                    <p className="font-bold mt-0.5">₹{opsHubData.metrics.invoicedRevenue.toLocaleString("en-IN")}</p>
                  </div>
                  <div>
                    <p className="text-primary font-medium">Collected</p>
                    <p className="font-bold text-primary mt-0.5">₹{opsHubData.metrics.collectedRevenue.toLocaleString("en-IN")}</p>
                  </div>
                  <div>
                    <p className="text-rose-600 font-medium">Overdue Dues</p>
                    <p className="font-bold text-rose-600 mt-0.5">₹{opsHubData.metrics.outstandingDues.toLocaleString("en-IN")}</p>
                  </div>
                </div>
              </div>
            ) : null}
          </DialogContent>
        </Dialog>

        {/* Readiness Checklist Dialog */}
        <Dialog open={readinessModal != null} onOpenChange={(open) => !open && setReadinessModal(null)}>
          <DialogContent className="sm:max-w-md max-h-[88vh] overflow-y-auto">
            <DialogHeader>
              <div className="flex items-center justify-between">
                <DialogTitle className="flex items-center gap-2">
                  <CheckCircle className="h-5 w-5 text-primary" />
                  Setup Readiness — {readinessModal?.name}
                </DialogTitle>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 text-[11px] gap-1 text-primary border-primary/30"
                  onClick={() => setShowGuidelines(true)}
                >
                  <BookOpen className="h-3 w-3" /> Setup SOP
                </Button>
              </div>
              <DialogDescription>
                Verification checklist required before activating branch operations.
              </DialogDescription>
            </DialogHeader>

            {readinessLoading ? (
              <div className="py-8 text-center text-sm text-muted-foreground">Evaluating setup prerequisites…</div>
            ) : readinessData ? (
              <div className="space-y-4 pt-2">
                <div className="flex items-center justify-between p-3 bg-muted/40 rounded-xl border">
                  <div>
                    <p className="text-xs text-muted-foreground font-medium">Readiness Score</p>
                    <p className="font-display font-bold text-2xl text-foreground mt-0.5">{readinessData.score}%</p>
                  </div>
                  <Badge variant={readinessData.isReady ? "default" : "destructive"} className="text-xs">
                    {readinessData.isReady ? "Ready for Activation" : "Incomplete Setup"}
                  </Badge>
                </div>

                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {readinessData.checklist.map((item) => (
                    <div
                      key={item.key}
                      className={`p-2.5 rounded-lg border text-xs flex items-start gap-2.5 ${
                        item.passed
                          ? "bg-card"
                          : item.critical
                            ? "bg-rose-500/5 border-rose-500/30"
                            : "bg-amber-500/5 border-amber-500/30"
                      }`}
                    >
                      {item.passed ? (
                        <CheckCircle2 className="h-4 w-4 text-green-500 shrink-0 mt-0.5" />
                      ) : (
                        <XCircle className="h-4 w-4 text-rose-500 shrink-0 mt-0.5" />
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between">
                          <p className="font-semibold text-foreground">{item.label}</p>
                          {item.critical && (
                            <span className="text-[10px] text-amber-600 uppercase font-medium">Critical</span>
                          )}
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-0.5">{item.message}</p>
                      </div>

                      {/* Interactive Action Button to fix failing item */}
                      {!item.passed && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[10px] shrink-0 font-medium ml-1 border-primary/40 text-primary hover:bg-primary/10 gap-0.5"
                          onClick={() => {
                            if (
                              item.actionKey === "edit_branch" ||
                              item.key === "basic_profile" ||
                              item.key === "services_configured" ||
                              item.key === "legal_entity" ||
                              item.key === "operational_notes"
                            ) {
                              const target = readinessModal;
                              setReadinessModal(null);
                              if (target) openEdit(target);
                            } else if (
                              item.actionKey === "assign_manager" ||
                              item.key === "manager_account_assignment"
                            ) {
                              const target = readinessModal;
                              setReadinessModal(null);
                              if (target) openAssignments(target);
                            } else if (item.actionHref) {
                              window.location.href = item.actionHref;
                            } else if (item.actionKey === "goto_cities" || item.key === "city_assignment") {
                              window.location.href = "/admin/cities";
                            } else if (
                              item.actionKey === "assign_staff" ||
                              item.key === "staff_allocated" ||
                              item.key === "supervisor_configuration"
                            ) {
                              window.location.href = `/admin/staff?branchId=${readinessData.branchId}`;
                            } else if (item.actionKey === "goto_franchisees" || item.key === "franchise_partner") {
                              window.location.href = "/admin/franchisees";
                            }
                          }}
                        >
                          {item.actionLabel || "Fix"} <ArrowUpRight className="h-2.5 w-2.5" />
                        </Button>
                      )}
                    </div>
                  ))}
                </div>

                <DialogFooter className="flex gap-2 sm:justify-between items-center pt-2">
                  <Button variant="outline" size="sm" onClick={() => setReadinessModal(null)}>
                    Close
                  </Button>
                  <div className="flex gap-2">
                    {!readinessData.isReady && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-xs text-amber-600 hover:text-amber-700"
                        onClick={() => handleActivate(readinessData.branchId, true)}
                      >
                        Force Activate
                      </Button>
                    )}
                    <Button
                      size="sm"
                      className="bg-emerald-600 hover:bg-emerald-700 text-white text-xs"
                      disabled={!readinessData.isReady}
                      onClick={() => handleActivate(readinessData.branchId, false)}
                    >
                      <CheckCircle2 className="h-3.5 w-3.5 mr-1" /> Confirm Activation
                    </Button>
                  </div>
                </DialogFooter>
              </div>
            ) : null}
          </DialogContent>
        </Dialog>

        {/* Branch User Assignments & Governance Dialog */}
        <Dialog open={assignmentsModal != null} onOpenChange={(open) => !open && setAssignmentsModal(null)}>
          <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
            <DialogHeader>
              <div className="flex items-center justify-between pr-4">
                <DialogTitle className="flex items-center gap-2">
                  <Shield className="h-5 w-5 text-primary" />
                  Branch Governance & Assignments — {assignmentsModal?.name}
                </DialogTitle>
                <Badge variant={assignmentsModal?.isCompanyOperated ? "secondary" : "outline"} className="text-xs">
                  {assignmentsModal?.isCompanyOperated ? "COCO" : "FOFO"}
                </Badge>
              </div>
              <DialogDescription>
                Assign and replace Branch Managers, Supervisors, and view appointment history.
              </DialogDescription>
            </DialogHeader>

            {assignmentsLoading ? (
              <div className="py-8 text-center text-sm text-muted-foreground">Loading branch assignments…</div>
            ) : (
              <div className="space-y-5 pt-2">
                {/* Active Assignments */}
                <div className="space-y-2">
                  <h4 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
                    <Users className="h-3.5 w-3.5 text-primary" /> Active Assignments
                  </h4>
                  {assignmentsList.filter((a) => a.isActive).length === 0 ? (
                    <div className="p-4 rounded-xl border border-dashed text-center text-xs text-muted-foreground">
                      No active manager or supervisor currently assigned to this branch.
                    </div>
                  ) : (
                    <div className="divide-y divide-border border rounded-xl overflow-hidden text-xs">
                      {assignmentsList
                        .filter((a) => a.isActive)
                        .map((a) => (
                          <div key={a.id} className="p-3 flex items-center justify-between gap-3 bg-card">
                            <div className="space-y-0.5">
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-foreground text-sm">
                                  {a.userName || `User #${a.userId}`}
                                </span>
                                <Badge variant="secondary" className="text-[11px] capitalize">
                                  {a.assignmentRole.replace("_", " ")}
                                </Badge>
                              </div>
                              <p className="text-[11px] text-muted-foreground">
                                {a.userPhone && `Phone: ${a.userPhone} • `}
                                Effective from: {new Date(a.effectiveFrom).toLocaleDateString("en-IN")}
                              </p>
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              className="text-xs h-7 text-rose-600 hover:bg-rose-50 border-rose-200"
                              onClick={() => handleRevokeAssignment(a.id)}
                            >
                              <Trash2 className="h-3 w-3 mr-1" /> Revoke
                            </Button>
                          </div>
                        ))}
                    </div>
                  )}
                </div>

                {/* Appoint or Replace Manager */}
                <div className="p-4 bg-muted/40 rounded-xl border space-y-3">
                  <h4 className="text-xs font-semibold uppercase text-foreground flex items-center gap-1.5">
                    <UserPlus className="h-3.5 w-3.5 text-primary" /> Appoint or Replace Assignment
                  </h4>
                  <div className="grid sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <Label className="text-xs">Select Candidate User *</Label>
                      <Select value={newAssignUserId} onValueChange={setNewAssignUserId}>
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue placeholder="Select user by name/phone" />
                        </SelectTrigger>
                        <SelectContent className="max-h-56">
                          {candidateUsers.map((u) => (
                            <SelectItem key={u.id} value={String(u.id)} className="text-xs">
                              {u.name} ({u.phone}) — {u.role}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1">
                      <Label className="text-xs">Assignment Role</Label>
                      <Select value={newAssignRole} onValueChange={setNewAssignRole}>
                        <SelectTrigger className="h-8 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="branch_manager">Branch Manager</SelectItem>
                          <SelectItem value="supervisor">Supervisor</SelectItem>
                          <SelectItem value="staff">Staff</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  {newAssignRole === "branch_manager" && (
                    <div className="space-y-1">
                      <Label className="text-xs">Replacement Reason (Optional)</Label>
                      <Input
                        className="h-8 text-xs"
                        placeholder="e.g. Relocation, performance, structural reorganization"
                        value={replaceReason}
                        onChange={(e) => setReplaceReason(e.target.value)}
                      />
                    </div>
                  )}

                  <div className="flex justify-end gap-2 pt-1">
                    {newAssignRole === "branch_manager" ? (
                      <Button
                        size="sm"
                        className="text-xs h-8"
                        onClick={() => handleAssignOrReplace(true)}
                        disabled={!newAssignUserId}
                      >
                        <UserPlus className="h-3 w-3 mr-1" /> Replace Branch Manager
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        className="text-xs h-8"
                        onClick={() => handleAssignOrReplace(false)}
                        disabled={!newAssignUserId}
                      >
                        <UserPlus className="h-3 w-3 mr-1" /> Assign Role
                      </Button>
                    )}
                  </div>
                </div>

                {/* Assignment History */}
                {assignmentsList.some((a) => !a.isActive) && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase text-muted-foreground flex items-center gap-1.5">
                      <History className="h-3.5 w-3.5" /> Historical / Revoked Assignments
                    </h4>
                    <div className="divide-y divide-border border rounded-xl overflow-hidden text-xs max-h-40 overflow-y-auto">
                      {assignmentsList
                        .filter((a) => !a.isActive)
                        .map((a) => (
                          <div key={a.id} className="p-2.5 flex items-center justify-between text-muted-foreground bg-muted/10">
                            <div>
                              <p className="font-medium text-foreground">
                                {a.userName || `User #${a.userId}`} ({a.assignmentRole})
                              </p>
                              <p className="text-[10px]">
                                Active: {new Date(a.effectiveFrom).toLocaleDateString("en-IN")} — Revoked:{" "}
                                {a.revokedAt ? new Date(a.revokedAt).toLocaleDateString("en-IN") : "Ended"}
                              </p>
                            </div>
                            <Badge variant="outline" className="text-[10px] text-muted-foreground">
                              Revoked
                            </Badge>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setAssignmentsModal(null)}>
                Close
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Create Branch Dialog */}
        <Dialog open={createOpen} onOpenChange={setCreateOpen}>
          <DialogContent className="sm:max-w-lg max-h-[92vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Register Branch / Service Center</DialogTitle>
              <DialogDescription>
                Configure a new company-operated (COCO) service center.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div className="flex items-center justify-between p-2.5 bg-primary/5 border border-primary/20 rounded-lg text-xs text-primary">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-4 w-4 shrink-0" />
                  <span>New to branch setup? Follow the 5-step SOP.</span>
                </div>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs font-semibold text-primary underline"
                  onClick={() => setShowGuidelines(true)}
                >
                  View Setup SOP
                </Button>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Branch Name *</Label>
                  <Input
                    placeholder="e.g. Noida Sector 62 Hub"
                    value={createForm.name}
                    onChange={(e) => setCreateForm((f) => ({ ...f, name: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Branch Code</Label>
                  <Input
                    placeholder="e.g. BR-NOI-01"
                    value={createForm.code}
                    onChange={(e) => setCreateForm((f) => ({ ...f, code: e.target.value }))}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">City Name *</Label>
                  <Input
                    placeholder="City"
                    value={createForm.city}
                    onChange={(e) => setCreateForm((f) => ({ ...f, city: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs">City Mapping</Label>
                    <ContextHelp
                      title="Municipal City Association"
                      description="Maps this operational branch to a registered city record in the cities master catalog."
                      size="xs"
                    />
                  </div>
                  <SearchableCombobox
                    items={(citiesQuery.data || []).map((c) => ({ value: String(c.id), label: c.name }))}
                    value={createForm.cityId}
                    onValueChange={(val) => {
                      const city = citiesQuery.data?.find((c) => String(c.id) === val);
                      setCreateForm((f) => ({
                        ...f,
                        cityId: val,
                        city: city ? city.name : f.city,
                      }));
                    }}
                    placeholder="Select city..."
                    searchPlaceholder="Search city name..."
                    emptyText="No cities found"
                    testId="create-branch-city-combobox"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Operating Model</Label>
                  <div className="flex items-center gap-2 h-9 px-3 bg-muted/40 rounded-md border text-xs font-medium text-foreground">
                    <Shield className="h-3.5 w-3.5 text-primary" />
                    <span>Company-Operated (COCO)</span>
                    <Badge variant="secondary" className="text-[10px] ml-auto py-0 px-1">Mandatory</Badge>
                  </div>
                  <p className="text-[11px] text-muted-foreground">New branches are strictly company-owned and operated.</p>
                </div>

                <div className="space-y-1">
                  <Label className="text-xs">Billing Legal Entity</Label>
                  <Select
                    value={createForm.legalEntityId}
                    onValueChange={(val) => setCreateForm((f) => ({ ...f, legalEntityId: val }))}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select legal entity" />
                    </SelectTrigger>
                    <SelectContent>
                      {legalEntitiesList.map((le) => (
                        <SelectItem key={le.id} value={String(le.id)}>
                          {le.name} ({le.code})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="rounded-xl border border-border bg-muted/30 p-3 space-y-3">
                <div>
                  <p className="text-sm font-semibold">Office check-out location</p>
                  <p className="text-xs text-muted-foreground">
                    Set the real office GPS coordinates for evening check-out. Morning field check-in remains unrestricted by the office geofence.
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="branch-office-lat">Office latitude</Label>
                    <Input id="branch-office-lat" type="number" step="any" placeholder="Latitude"
                      value={editForm.officeLatitude}
                      onChange={(e) => setEditForm(f => ({ ...f, officeLatitude: e.target.value }))} />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="branch-office-lng">Office longitude</Label>
                    <Input id="branch-office-lng" type="number" step="any" placeholder="Longitude"
                      value={editForm.officeLongitude}
                      onChange={(e) => setEditForm(f => ({ ...f, officeLongitude: e.target.value }))} />
                  </div>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="branch-office-radius">Check-out radius (metres)</Label>
                  <Input id="branch-office-radius" type="number" min={25} max={1000} step={25}
                    value={editForm.officeGeofenceRadiusMeters}
                    onChange={(e) => setEditForm(f => ({ ...f, officeGeofenceRadiusMeters: e.target.value }))} />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Manager Name</Label>
                  <Input
                    placeholder="Branch Manager"
                    value={createForm.managerName}
                    onChange={(e) => setCreateForm((f) => ({ ...f, managerName: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <PhoneInput
                    label="Phone"
                    optional
                    value={createForm.phone}
                    onChange={(v) => setCreateForm((f) => ({ ...f, phone: v }))}
                    error={createPhoneError}
                    onErrorChange={setCreatePhoneError}
                  />
                </div>
              </div>

              <div className="space-y-1">
                <Label className="text-xs">Operational Notes</Label>
                <Input
                  placeholder="Service area, society coverage, or parking notes"
                  value={createForm.operationalNotes}
                  onChange={(e) => setCreateForm((f) => ({ ...f, operationalNotes: e.target.value }))}
                />
              </div>
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={() => setCreateOpen(false)} disabled={isSubmitting}>
                Cancel
              </Button>
              <Button onClick={handleCreate} disabled={isSubmitting}>
                {isSubmitting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Save Branch
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Edit Branch Dialog */}
        <Dialog open={editingBranch != null} onOpenChange={(open) => !open && setEditingBranch(null)}>
          <DialogContent className="sm:max-w-lg max-h-[92vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Edit Branch: {editingBranch?.name}</DialogTitle>
              <DialogDescription>Update branch settings, legal entity, and operating model.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-2">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Branch Name</Label>
                  <Input
                    value={editForm.name}
                    onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Branch Code</Label>
                  <Input
                    value={editForm.code}
                    onChange={(e) => setEditForm((f) => ({ ...f, code: e.target.value }))}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Operating Model</Label>
                  <Select
                    value={editForm.isCompanyOperated ? "coco" : "fofo"}
                    onValueChange={(v) =>
                      setEditForm((f) => ({
                        ...f,
                        isCompanyOperated: v === "coco",
                        franchiseeId: v === "coco" ? "" : f.franchiseeId,
                      }))
                    }
                  >
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="coco">Company-Operated (COCO)</SelectItem>
                      <SelectItem value="fofo">Franchise-Operated (FOFO)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs">Billing Legal Entity</Label>
                  <Select
                    value={editForm.legalEntityId}
                    onValueChange={(val) => setEditForm((f) => ({ ...f, legalEntityId: val }))}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select legal entity" />
                    </SelectTrigger>
                    <SelectContent>
                      {legalEntitiesList.map((le) => (
                        <SelectItem key={le.id} value={String(le.id)}>
                          {le.name} ({le.code})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              {!editForm.isCompanyOperated && (
                <div className="space-y-1">
                  <Label className="text-xs">Franchise Partner</Label>
                  <Select
                    value={editForm.franchiseeId}
                    onValueChange={(val) => setEditForm((f) => ({ ...f, franchiseeId: val }))}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select franchise partner" />
                    </SelectTrigger>
                    <SelectContent>
                      {franchiseesQuery.data?.map((fr) => (
                        <SelectItem key={fr.id} value={String(fr.id)}>
                          {fr.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label className="text-xs">Manager Name</Label>
                  <Input
                    value={editForm.managerName}
                    onChange={(e) => setEditForm((f) => ({ ...f, managerName: e.target.value }))}
                  />
                </div>
                <div className="space-y-1">
                  <PhoneInput
                    label="Phone"
                    optional
                    value={editForm.phone}
                    onChange={(v) => setEditForm((f) => ({ ...f, phone: v }))}
                    error={editPhoneError}
                    onErrorChange={setEditPhoneError}
                  />
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setEditingBranch(null)}>
                Cancel
              </Button>
              <Button onClick={handleUpdate}>Update Branch</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Suspend Branch Modal */}
        <Dialog open={suspendModal != null} onOpenChange={(open) => !open && setSuspendModal(null)}>
          <DialogContent className="sm:max-w-md max-h-[88vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle className="text-rose-600 flex items-center gap-2">
                <ShieldAlert className="h-5 w-5" />
                Suspend Branch: {suspendModal?.name}
              </DialogTitle>
              <DialogDescription>
                Suspending this branch will revoke active sessions for all its staff and cleaners, freeze daily
                routes, and halt new bookings.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 pt-2">
              <Label className="text-xs">Mandatory Suspension Reason *</Label>
              <Input
                placeholder="e.g. Contract audit failure, license hold, or facility closure"
                value={suspendReason}
                onChange={(e) => setSuspendReason(e.target.value)}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setSuspendModal(null)}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={handleSuspend}>
                Confirm Suspension
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Branch Setup Guidelines & Operations SOP Modal */}
        <BranchSetupGuidelinesModal open={showGuidelines} onOpenChange={setShowGuidelines} />
      </div>
    </AdminLayout>
  );
}
