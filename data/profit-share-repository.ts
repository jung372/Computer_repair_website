import { ensureDatabase, getD1 } from "@/data/database";

export const PROFIT_SHARE_POLICY_VERSION = "2026-10-09-v1";

type ProfitShareRow = {
  public_id: string;
  serial_no: number;
  completed_date: string;
  receipt_type: string;
  income: number;
  assignee_account_id: string | null;
  assignee_role: string | null;
  assignee_name: string | null;
};

export type ProfitShareRecord = {
  publicId: string;
  serialNumber: number;
  completedDate: string;
  receiptType: string;
  income: number;
  performerName: string;
  performerRole: "OWNER" | "STAFF" | null;
  allocationStatus: "ALLOCATED" | "REVIEW_REQUIRED";
  ownerAmount: number;
  staffAmount: number;
  advertisingAmount: number;
};

export function allocateProfitShare(row: ProfitShareRow): ProfitShareRecord {
  const income = Number(row.income);
  const base = {
    publicId: row.public_id,
    serialNumber: Number(row.serial_no),
    completedDate: row.completed_date,
    receiptType: row.receipt_type,
    income,
    performerName: row.assignee_name || "수행자 확인 필요",
  };
  const pending: ProfitShareRecord = {
    ...base, performerRole: null, allocationStatus: "REVIEW_REQUIRED",
    ownerAmount: 0, staffAmount: 0, advertisingAmount: 0,
  };
  if (!Number.isSafeInteger(income) || income < 0) return pending;
  if (row.receipt_type === "오프라인접수" || row.receipt_type === "기타접수") {
    return { ...base, performerName: "운영자", performerRole: "OWNER", allocationStatus: "ALLOCATED", ownerAmount: income, staffAmount: 0, advertisingAmount: 0 };
  }
  if (row.receipt_type !== "온라인접수" && row.receipt_type !== "콜센터접수") return pending;
  if (!row.assignee_account_id || (row.assignee_role !== "OWNER" && row.assignee_role !== "STAFF")) return pending;
  if (row.assignee_role === "OWNER") {
    const advertisingAmount = Math.floor(income * 30 / 100);
    return { ...base, performerRole: "OWNER", allocationStatus: "ALLOCATED", ownerAmount: income - advertisingAmount, staffAmount: 0, advertisingAmount };
  }
  const staffAmount = Math.floor(income * 50 / 100);
  const advertisingAmount = Math.floor(income * 25 / 100);
  return { ...base, performerRole: "STAFF", allocationStatus: "ALLOCATED", ownerAmount: income - staffAmount - advertisingAmount, staffAmount, advertisingAmount };
}

const settlementStatuses = new Set(["SHIPPED", "ONSITE_COMPLETED", "COMPANY_UNPAID",
  "TECH_PERSONAL_CALL", "COMPANY_PERSONAL_CALL", "COMPLETED"]);

type AnalyticsRow = ProfitShareRow & {
  received_date: string;
  created_at: string;
  region_public: string;
  status: string;
  total_amount: number;
  material_cost: number;
  vat_amount: number;
};

async function opaqueKey(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

export async function getAnalyticsOperations(from: string, to: string, namespace: string) {
  await ensureDatabase();
  const { results } = await getD1().prepare(`
    SELECT requests.public_id, 0 AS serial_no, requests.created_at, requests.region_public, requests.status,
           operations.received_date, operations.completed_date, operations.receipt_type,
           operations.total_amount, operations.material_cost,
           operations.vat_amount + operations.material_vat_amount AS vat_amount,
           operations.technician_income AS income,
           operations.assignee_account_id, account.role AS assignee_role, NULL AS assignee_name
    FROM service_requests requests
    INNER JOIN request_operations operations ON operations.request_id = requests.id
    LEFT JOIN admins account ON account.id = operations.assignee_account_id
    WHERE requests.deleted_at IS NULL AND
      (operations.received_date BETWEEN ? AND ? OR operations.completed_date BETWEEN ? AND ?)
    ORDER BY requests.id LIMIT 5001
  `).bind(from, to, from, to).all<AnalyticsRow>();
  if (results.length > 5000) return null;
  const records = await Promise.all(results.map(async row => {
    const cancelled = row.status.endsWith("CANCELED");
    const completed = Boolean(row.completed_date && settlementStatuses.has(row.status));
    const split = completed ? allocateProfitShare(row) : null;
    const confirmed = split?.allocationStatus === "ALLOCATED";
    const region = row.region_public.match(/^([가-힣]{2,12} (?:[가-힣]{2,12} )?[가-힣]{1,11}[시군구])(?:\s|$)/u)?.[1] ?? "";
    const created = Date.parse(row.created_at);
    const requestedAt = Number.isFinite(created) &&
      new Date(created + 9 * 3600000).toISOString().slice(0, 10) === row.received_date
      ? new Date(created).toISOString() : row.received_date;
    const channel = row.receipt_type === "온라인접수" ? "online" : row.receipt_type === "콜센터접수" ? "phone"
      : row.receipt_type === "오프라인접수" || row.receipt_type === "기타접수" ? "offline" : "unknown";
    return {
      id: await opaqueKey(namespace + ":" + row.public_id), requestedAt, region, channel,
      status: cancelled ? "cancelled" : completed ? "completed" : "open",
      allocation: confirmed ? "confirmed" : "pending",
      ...(completed ? { completedDay: row.completed_date, gross: row.total_amount, materials: row.material_cost,
        vat: row.vat_amount, outstanding: row.status === "COMPANY_UNPAID" ? row.total_amount : 0 } : {}),
      ...(confirmed ? { ownerShare: split.ownerAmount, agencyShare: split.advertisingAmount, staffShare: split.staffAmount } : {})
    };
  }));
  return { records, fingerprint: await opaqueKey(JSON.stringify(records)) };
}

export async function getProfitShareReport(from: string, to: string) {
  await ensureDatabase();
  const db = getD1();
  const result = await db.prepare(`
    SELECT requests.public_id, serial.serial_no, operations.completed_date,
           operations.receipt_type, operations.technician_income AS income,
           operations.assignee_account_id, account.role AS assignee_role,
           COALESCE(NULLIF(account.display_name, ''), NULLIF(account.login_name, '')) AS assignee_name
    FROM service_requests requests
    INNER JOIN request_operations operations ON operations.request_id = requests.id
    INNER JOIN request_serials serial ON serial.request_id = requests.id
    LEFT JOIN admins account ON account.id = operations.assignee_account_id
    WHERE requests.deleted_at IS NULL
      AND requests.status IN ('SHIPPED', 'ONSITE_COMPLETED', 'COMPANY_UNPAID',
                              'TECH_PERSONAL_CALL', 'COMPANY_PERSONAL_CALL', 'COMPLETED')
      AND operations.completed_date >= ? AND operations.completed_date <= ?
    ORDER BY operations.completed_date DESC, serial.serial_no DESC
  `).bind(from, to).all<ProfitShareRow>();
  const records = result.results.map(allocateProfitShare);
  const allocated = records.filter((record) => record.allocationStatus === "ALLOCATED");
  const pending = records.filter((record) => record.allocationStatus === "REVIEW_REQUIRED");
  return {
    policyVersion: PROFIT_SHARE_POLICY_VERSION,
    from, to,
    accrualOnly: true,
    historicalPerformerBasis: "assigned_account_role",
    totals: {
      count: records.length,
      income: records.reduce((sum, record) => sum + record.income, 0),
      allocatedCount: allocated.length,
      pendingCount: pending.length,
      pendingIncome: pending.reduce((sum, record) => sum + record.income, 0),
      ownerAmount: allocated.reduce((sum, record) => sum + record.ownerAmount, 0),
      staffAmount: allocated.reduce((sum, record) => sum + record.staffAmount, 0),
      advertisingAmount: allocated.reduce((sum, record) => sum + record.advertisingAmount, 0),
    },
    records,
  };
}
