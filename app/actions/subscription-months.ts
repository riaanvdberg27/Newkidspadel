"use server"

import { db } from "@/lib/db"
import { subscriptionMonths, enrollments, packages } from "@/lib/db/schema"
import { eq, and, inArray, asc, desc, sql } from "drizzle-orm"
import { requireAdmin } from "@/lib/admin-auth"
import { revalidatePath } from "next/cache"
import { getEnrollmentVoucherDiscount, redeemVoucher } from "./referrals"
import {
  BILLING_START_YEAR,
  BILLING_START_MONTH,
  currentBillingYear,
  getBillingWindow,
} from "@/lib/billing-utils"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type SubscriptionMonthRow = {
  id: number
  enrollmentId: number
  year: number
  month: number
  amountCents: number
  status: string
  discountPct: number
  discountRandCents: number
  discountReason: string | null
  /** For status "partial": the adjusted amount due for the month (replaces the full amount). */
  paidCents: number | null
  partialReason: string | null
  /** Extra amount received above the amount due (only when status === "overpaid"). */
  overpaidCents: number | null
  overpaidReason: string | null
  paymentReference: string | null
  notes: string | null
  paidAt: Date | null
  createdAt: Date
  updatedAt: Date
}

/** Effective amount due for a month after both the % and fixed-Rand discounts. */
function effectiveMonthCents(amountCents: number, discountPct: number, discountRandCents: number): number {
  const afterPct = Math.round(amountCents * (1 - (discountPct ?? 0) / 100))
  return Math.max(0, afterPct - (discountRandCents ?? 0))
}

/**
 * Apply a redeemed voucher's discount onto an enrollment's *newly generated*
 * (still pristine — never manually edited) outstanding billing months, so
 * the voucher discount "pulls through" onto the billing ledger automatically.
 *
 * - 'once' vouchers apply only to the earliest outstanding month.
 * - 'indefinite' vouchers apply to every outstanding month until cancelled.
 *
 * Only touches rows with discountPct=0, discountRandCents=0, no discountReason,
 * and status='outstanding' — so it never overwrites an admin's manual edit.
 */
async function syncVoucherDiscountForEnrollment(enrollmentId: number): Promise<void> {
  const voucher = await getEnrollmentVoucherDiscount(enrollmentId)
  if (!voucher) return

  const pct = voucher.discountType === "percent" ? voucher.discountPercent : 0
  const rand = voucher.discountType === "rand" ? voucher.discountRandCents : 0
  const reason = `Voucher: ${voucher.code}`

  const pristineRows = await db
    .select({ id: subscriptionMonths.id, year: subscriptionMonths.year, month: subscriptionMonths.month })
    .from(subscriptionMonths)
    .where(
      and(
        eq(subscriptionMonths.enrollmentId, enrollmentId),
        eq(subscriptionMonths.status, "outstanding"),
        eq(subscriptionMonths.discountPct, 0),
        eq(subscriptionMonths.discountRandCents, 0),
        sql`${subscriptionMonths.discountReason} IS NULL`,
      ),
    )
    .orderBy(asc(subscriptionMonths.year), asc(subscriptionMonths.month))

  if (pristineRows.length === 0) return

  const targetIds =
    voucher.recurrence === "indefinite" ? pristineRows.map((r) => r.id) : [pristineRows[0].id]

  await db
    .update(subscriptionMonths)
    .set({ discountPct: pct, discountRandCents: rand, discountReason: reason, updatedAt: new Date() })
    .where(inArray(subscriptionMonths.id, targetIds))
}

/**
 * Redeem the voucher a parent applied at signup but that has not been consumed
 * yet (it is only consumed once payment is confirmed). Marks it used, clears
 * the pending reference on every enrollment in that signup, and applies its
 * discount to the billing ledger. Returns true when a voucher was redeemed.
 */
async function redeemPendingVoucherForEnrollment(enrollmentId: number): Promise<boolean> {
  const [enr] = await db
    .select({ pendingVoucherId: enrollments.pendingVoucherId })
    .from(enrollments)
    .where(eq(enrollments.id, enrollmentId))
    .limit(1)
  const voucherId = enr?.pendingVoucherId
  if (!voucherId) return false

  await redeemVoucher(voucherId, enrollmentId)
  await db.update(enrollments).set({ pendingVoucherId: null }).where(eq(enrollments.pendingVoucherId, voucherId))
  await syncVoucherDiscountForEnrollment(enrollmentId)
  return true
}

export type BillingLedgerEntry = SubscriptionMonthRow & {
  childName: string
  parentName: string
  parentEmail: string
  parentMobile: string
  packageName: string
  club: string
  referenceNumber: string
  enrollmentCreatedAt: Date
}

export type MonthLabel = { year: number; month: number; label: string }

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MONTH_NAMES = [
  "Jan","Feb","Mar","Apr","May","Jun",
  "Jul","Aug","Sep","Oct","Nov","Dec",
]

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatMonth(year: number, month: number): string {
  return `${MONTH_NAMES[month - 1]} ${year}`
}

// ---------------------------------------------------------------------------
// Generate / backfill months for a single enrollment (idempotent)
// ---------------------------------------------------------------------------

/**
 * Billing starts in the client's signup month (never earlier than Aug 2026)
 * and always runs 12+ months ahead, rolling over to the next calendar year.
 */
export async function generateMonthsForEnrollment(
  enrollmentId: number,
  amountCents: number,
  signupDate?: Date | null,
): Promise<void> {
  const months = getBillingWindow(signupDate)
  for (const { year: y, month: m } of months) {
    await db
      .insert(subscriptionMonths)
      .values({
        enrollmentId,
        year: y,
        month: m,
        amountCents,
        status: "outstanding",
      })
      .onConflictDoNothing()
  }
  await syncVoucherDiscountForEnrollment(enrollmentId)
}

// ---------------------------------------------------------------------------
// Backfill ALL active/pending enrollments (idempotent — safe to run anytime)
// ---------------------------------------------------------------------------

export async function backfillAllEnrollments(): Promise<{ generated: number }> {
  try {
    await requireAdmin()
  } catch {
    return { generated: 0 }
  }

  // Generate/show billing months for enrollments that are currently enrolled
  // — "active" (payment confirmed via webhook) and "pending" (signed up and
  // training, but awaiting first payment confirmation — common for EFT
  // payers). Inactive/cancelled enrollments — including test signups —
  // must never appear in billing.
  const rows = await db
    .select({
      id: enrollments.id,
      packageName: enrollments.packageName,
      status: enrollments.status,
      paymentType: enrollments.paymentType,
      createdAt: enrollments.createdAt,
      parentAddOnAmount: enrollments.parentAddOnAmount,
      isParentSignup: enrollments.isParentSignup,
    })
    .from(enrollments)
    .where(inArray(enrollments.status, ["active", "pending"]))

  // Load package prices for lookup
  const pkgRows = await db.select({ name: packages.name, price: packages.price }).from(packages)
  const pkgMap = new Map(pkgRows.map((p) => [p.name, p.price]))

  let generated = 0
  for (const enr of rows) {
    // Only generate months for monthly packages
    if (enr.paymentType === "once-off") continue
    // Include the parent self-enrollment add-on (e.g. Family Package parent
    // joining their own/a child's session) — stored on the enrollment row
    // but must be folded into the monthly amount, never dropped.
    // A parent's own signup row is billed only its add-on price (no package price on top).
    const amountCents = enr.isParentSignup
      ? (enr.parentAddOnAmount ?? 0) * 100
      : ((pkgMap.get(enr.packageName) ?? 0) + (enr.parentAddOnAmount ?? 0)) * 100
    // Start at the signup month, never earlier; extends 12+ months and rolls into the next year
    const months = getBillingWindow(enr.createdAt)
    for (const { year: y, month: m } of months) {
      const result = await db
        .insert(subscriptionMonths)
        .values({
          enrollmentId: enr.id,
          year: y,
          month: m,
          amountCents,
          status: "outstanding",
        })
        .onConflictDoNothing()
        .returning({ id: subscriptionMonths.id })
      if (result.length > 0) generated++
    }
    await syncVoucherDiscountForEnrollment(enr.id)
  }

  revalidatePath("/admin")
  return { generated }
}

// ---------------------------------------------------------------------------
// Deactivation — drop unpaid months from the deactivation month onward
// ---------------------------------------------------------------------------

/**
 * Called when enrollments are made inactive. Removes their still-unpaid months
 * from the current month onward so no future revenue is expected. Paid and
 * partially-paid months, and earlier unpaid arrears, are left untouched.
 */
export async function removeUnpaidMonthsFromNow(enrollmentIds: number[]): Promise<{ removed: number }> {
  await requireAdmin()
  if (enrollmentIds.length === 0) return { removed: 0 }
  const nowSA = new Date(Date.now() + 2 * 60 * 60 * 1000)
  const fromIndex = nowSA.getUTCFullYear() * 12 + nowSA.getUTCMonth() + 1
  const result = await db
    .delete(subscriptionMonths)
    .where(
      and(
        inArray(subscriptionMonths.enrollmentId, enrollmentIds),
        eq(subscriptionMonths.status, "outstanding"),
        sql`COALESCE(${subscriptionMonths.paidCents}, 0) = 0`,
        sql`(${subscriptionMonths.year} * 12 + ${subscriptionMonths.month}) >= ${fromIndex}`,
      ),
    )
  revalidatePath("/admin")
  return { removed: result.rowCount ?? 0 }
}

// ---------------------------------------------------------------------------
// Get months for a single enrollment
// ---------------------------------------------------------------------------

export async function getMonthsForEnrollment(
  enrollmentId: number,
): Promise<SubscriptionMonthRow[]> {
  const rows = await db
    .select()
    .from(subscriptionMonths)
    .where(eq(subscriptionMonths.enrollmentId, enrollmentId))
    .orderBy(asc(subscriptionMonths.year), asc(subscriptionMonths.month))
  return rows
}

// ---------------------------------------------------------------------------
// Get months for a specific set of enrollments (used by admin Excel export)
// ---------------------------------------------------------------------------

/**
 * Fetch every subscription-month row for a given list of enrollment IDs.
 * Used by the admin Sign-ups "Export to Excel" feature to build a per-month
 * breakdown of which kids were enrolled/billed at each club, for each month.
 * Admin-only — the caller must already be authenticated as admin.
 */
export async function getMonthlyBillingRows(
  enrollmentIds: number[],
): Promise<Pick<SubscriptionMonthRow, "enrollmentId" | "year" | "month" | "status" | "amountCents" | "paidCents">[]> {
  await requireAdmin()
  if (enrollmentIds.length === 0) return []
  const rows = await db
    .select({
      enrollmentId: subscriptionMonths.enrollmentId,
      year: subscriptionMonths.year,
      month: subscriptionMonths.month,
      status: subscriptionMonths.status,
      amountCents: subscriptionMonths.amountCents,
      paidCents: subscriptionMonths.paidCents,
    })
    .from(subscriptionMonths)
    .where(inArray(subscriptionMonths.enrollmentId, enrollmentIds))
    .orderBy(asc(subscriptionMonths.year), asc(subscriptionMonths.month))
  return rows
}

// ---------------------------------------------------------------------------
// Get full billing ledger (all enrollments + their months)
// ---------------------------------------------------------------------------

export async function getBillingLedger(year = currentBillingYear()): Promise<BillingLedgerEntry[]> {
  try {
    await requireAdmin()
  } catch {
    return []
  }

  const rows = await db
    .select({
      id: subscriptionMonths.id,
      enrollmentId: subscriptionMonths.enrollmentId,
      year: subscriptionMonths.year,
      month: subscriptionMonths.month,
      amountCents: subscriptionMonths.amountCents,
      status: subscriptionMonths.status,
      discountPct: subscriptionMonths.discountPct,
      discountRandCents: subscriptionMonths.discountRandCents,
      discountReason: subscriptionMonths.discountReason,
      paidCents: subscriptionMonths.paidCents,
      partialReason: subscriptionMonths.partialReason,
      overpaidCents: subscriptionMonths.overpaidCents,
      overpaidReason: subscriptionMonths.overpaidReason,
      paymentReference: subscriptionMonths.paymentReference,
      notes: subscriptionMonths.notes,
      paidAt: subscriptionMonths.paidAt,
      createdAt: subscriptionMonths.createdAt,
      updatedAt: subscriptionMonths.updatedAt,
      childName: enrollments.childName,
      parentName: enrollments.parentName,
      parentEmail: enrollments.parentEmail,
      parentMobile: enrollments.parentMobile,
      packageName: enrollments.packageName,
      club: enrollments.club,
      referenceNumber: enrollments.referenceNumber,
      enrollmentCreatedAt: enrollments.createdAt,
    })
    .from(subscriptionMonths)
    .innerJoin(enrollments, eq(subscriptionMonths.enrollmentId, enrollments.id))
    .where(
      and(
        eq(subscriptionMonths.year, year),
        // Active/pending enrollments are billed. Inactive enrollments keep the
        // months already billed/paid (revenue history) — their unpaid months
        // from the deactivation date onward are removed by
        // removeUnpaidMonthsFromNow. Cancelled/test signups never appear.
        inArray(enrollments.status, ["active", "pending", "inactive"]),
      ),
    )
    .orderBy(asc(enrollments.childName), asc(subscriptionMonths.month))

  return rows
}

// ---------------------------------------------------------------------------
// Outstanding report — enrollments with at least one outstanding month
// ---------------------------------------------------------------------------

export type OutstandingEntry = {
  enrollmentId: number
  childName: string
  parentName: string
  parentEmail: string
  parentMobile: string
  packageName: string
  club: string
  referenceNumber: string
  outstandingMonths: {
    id: number
    year: number
    month: number
    amountCents: number
    remainingCents: number  // amountCents - paidCents (for partial) or amountCents
    status: string
    label: string
  }[]
  totalOutstandingCents: number
}

export async function getOutstandingReport(): Promise<OutstandingEntry[]> {
  try {
    await requireAdmin()
  } catch {
    return []
  }

  // Only months that have started count as outstanding, across every year —
  // so unpaid December months stay visible after the ledger rolls into January.
  const nowSA = new Date(Date.now() + 2 * 60 * 60 * 1000)
  const dueIndex = nowSA.getUTCFullYear() * 12 + nowSA.getUTCMonth() + 1

  // Include both 'outstanding' and 'partial' months — partial still has a balance
  const rows = await db
    .select({
      id: subscriptionMonths.id,
      enrollmentId: subscriptionMonths.enrollmentId,
      year: subscriptionMonths.year,
      month: subscriptionMonths.month,
      amountCents: subscriptionMonths.amountCents,
      discountPct: subscriptionMonths.discountPct,
      discountRandCents: subscriptionMonths.discountRandCents,
      discountReason: subscriptionMonths.discountReason,
      paidCents: subscriptionMonths.paidCents,
      status: subscriptionMonths.status,
      childName: enrollments.childName,
      parentName: enrollments.parentName,
      parentEmail: enrollments.parentEmail,
      parentMobile: enrollments.parentMobile,
      packageName: enrollments.packageName,
      club: enrollments.club,
      referenceNumber: enrollments.referenceNumber,
    })
    .from(subscriptionMonths)
    .innerJoin(enrollments, eq(subscriptionMonths.enrollmentId, enrollments.id))
    .where(
      and(
        sql`(${subscriptionMonths.year} * 12 + ${subscriptionMonths.month}) <= ${dueIndex}`,
        // Partial months are adjusted amounts that are settled — no balance remains.
        eq(subscriptionMonths.status, "outstanding"),
        // See getBillingLedger — inactive enrollments only retain arrears from
        // before they were deactivated.
        inArray(enrollments.status, ["active", "pending", "inactive"]),
      )
    )
    .orderBy(asc(enrollments.childName), asc(subscriptionMonths.month))

  // Group by enrollmentId
  const map = new Map<number, OutstandingEntry>()
  for (const row of rows) {
    if (!map.has(row.enrollmentId)) {
      map.set(row.enrollmentId, {
        enrollmentId: row.enrollmentId,
        childName: row.childName,
        parentName: row.parentName,
        parentEmail: row.parentEmail,
        parentMobile: row.parentMobile,
        packageName: row.packageName,
        club: row.club,
        referenceNumber: row.referenceNumber,
        outstandingMonths: [],
        totalOutstandingCents: 0,
      })
    }
    const entry = map.get(row.enrollmentId)!
    // Effective due amount after both the % and fixed-Rand discounts
    const discountedCents = effectiveMonthCents(row.amountCents, row.discountPct, row.discountRandCents)
    const remainingCents = discountedCents
    entry.outstandingMonths.push({
      id: row.id,
      year: row.year,
      month: row.month,
      amountCents: row.amountCents,
      remainingCents,
      status: row.status,
      label: formatMonth(row.year, row.month),
    })
    entry.totalOutstandingCents += remainingCents
  }

  return [...map.values()]
    .filter((e) => e.totalOutstandingCents > 0)
    .sort((a, b) => a.childName.localeCompare(b.childName))
}

// ---------------------------------------------------------------------------
// Revenue report — totals by month
// ---------------------------------------------------------------------------

export type RevenueMonthSummary = {
  year: number
  month: number
  label: string
  /** Total collected, including any overpayments. */
  paidCents: number
  /** Portion of paidCents that was received above the amount due. */
  overpaidCents: number
  outstandingCents: number
  waivedCents: number
  totalCents: number
  paidCount: number
  outstandingCount: number
}

export async function getRevenueReport(year = currentBillingYear()): Promise<RevenueMonthSummary[]> {
  try {
    await requireAdmin()
  } catch {
    return []
  }

  const rows = await db
    .select({
      year: subscriptionMonths.year,
      month: subscriptionMonths.month,
      status: subscriptionMonths.status,
      amountCents: subscriptionMonths.amountCents,
      discountPct: subscriptionMonths.discountPct,
      discountRandCents: subscriptionMonths.discountRandCents,
      paidCents: subscriptionMonths.paidCents,
      overpaidCents: subscriptionMonths.overpaidCents,
    })
    .from(subscriptionMonths)
    .innerJoin(enrollments, eq(subscriptionMonths.enrollmentId, enrollments.id))
    .where(
      and(
        eq(subscriptionMonths.year, year),
        // See getBillingLedger — paid months of inactive enrollments stay as revenue.
        inArray(enrollments.status, ["active", "pending", "inactive"]),
      ),
    )
    .orderBy(asc(subscriptionMonths.month))

  // Build summary per month
  const monthMap = new Map<string, RevenueMonthSummary>()
  const firstMonth = year === BILLING_START_YEAR ? BILLING_START_MONTH : 1
  for (let m = firstMonth; m <= 12; m++) {
    const key = `${year}-${m}`
    monthMap.set(key, {
      year,
      month: m,
      label: formatMonth(year, m),
      paidCents: 0,
      overpaidCents: 0,
      outstandingCents: 0,
      waivedCents: 0,
      totalCents: 0,
      paidCount: 0,
      outstandingCount: 0,
    })
  }

  for (const row of rows) {
    const key = `${row.year}-${row.month}`
    const summary = monthMap.get(key)
    if (!summary) continue
    const discountedCents = effectiveMonthCents(row.amountCents, row.discountPct, row.discountRandCents)
    summary.totalCents += discountedCents
    if (row.status === "paid") {
      summary.paidCents += discountedCents
      summary.paidCount++
    } else if (row.status === "overpaid") {
      // Overpaid: the full amount due plus the extra received counts as collected
      const extra = row.overpaidCents ?? 0
      summary.paidCents += discountedCents + extra
      summary.overpaidCents += extra
      summary.paidCount++
    } else if (row.status === "outstanding") {
      summary.outstandingCents += discountedCents
      summary.outstandingCount++
    } else if (row.status === "partial") {
      // Partial: an adjusted amount (e.g. started mid-month). It replaces the
      // full amount for the month, so it is fully collected with no balance.
      const adjusted = row.paidCents ?? 0
      summary.totalCents += adjusted - discountedCents
      summary.paidCents += adjusted
      summary.paidCount++
    }
  }

  return [...monthMap.values()]
}

// ---------------------------------------------------------------------------
// Mark a single month as paid / outstanding / waived / deferred
// ---------------------------------------------------------------------------

export async function updateMonthStatus(
  id: number,
  status: "outstanding" | "paid" | "partial" | "overpaid",
  opts?: {
    paymentReference?: string
    notes?: string
    discountPct?: number
    discountRandCents?: number
    discountReason?: string
    paidCents?: number
    partialReason?: string
    overpaidCents?: number
    overpaidReason?: string
  },
): Promise<{ ok: boolean; error?: string }> {
  try {
    await requireAdmin()

    if (status === "partial") {
      if (opts?.paidCents == null || opts.paidCents < 0) {
        return { ok: false, error: "Enter a valid adjusted amount for this month." }
      }
      const hasPartialReason = Boolean(opts.partialReason?.trim())
      const hasFullDiscountReason = (opts.discountPct ?? 0) >= 100 && Boolean(opts.discountReason?.trim())
      if (!hasPartialReason && !hasFullDiscountReason) {
        return { ok: false, error: "Please give a reason for the partial amount or the 100% discount." }
      }
    }

    if (status === "overpaid") {
      if (!opts?.overpaidCents || opts.overpaidCents <= 0) {
        return { ok: false, error: "Enter the extra amount that was overpaid." }
      }
      if (!opts.overpaidReason?.trim()) {
        return { ok: false, error: "Please give a reason for the overpayment." }
      }
    }

    const [existingRow] = await db
      .select()
      .from(subscriptionMonths)
      .where(eq(subscriptionMonths.id, id))
      .limit(1)

    // Marking a month paid consumes the parent's pending voucher (if any) and
    // pulls its discount onto the billing rows.
    let current = existingRow
    let redeemed = false
    if ((status === "paid" || status === "overpaid") && existingRow) {
      redeemed = await redeemPendingVoucherForEnrollment(existingRow.enrollmentId)
      if (redeemed) {
        const [fresh] = await db.select().from(subscriptionMonths).where(eq(subscriptionMonths.id, id)).limit(1)
        current = fresh ?? existingRow
      }
    }

    // The admin UI sends its (possibly stale) view of the discount. If it sent
    // no discount and the voucher was just applied, keep the voucher discount;
    // an unspecified Rand discount always keeps what is already on the row.
    const callerSentNoDiscount = !opts?.discountPct && !opts?.discountRandCents && !opts?.discountReason
    const useStoredDiscount = redeemed && callerSentNoDiscount

    await db
      .update(subscriptionMonths)
      .set({
        status,
        paidAt: status === "paid" || status === "overpaid" ? new Date() : null,
        overpaidCents: status === "overpaid" ? (opts?.overpaidCents ?? null) : null,
        overpaidReason: status === "overpaid" ? (opts?.overpaidReason?.trim() ?? null) : null,
        discountPct: useStoredDiscount ? (current?.discountPct ?? 0) : (opts?.discountPct ?? 0),
        discountRandCents: useStoredDiscount
          ? (current?.discountRandCents ?? 0)
          : (opts?.discountRandCents ?? current?.discountRandCents ?? 0),
        discountReason: useStoredDiscount ? (current?.discountReason ?? null) : (opts?.discountReason ?? null),
        paidCents: status === "partial" ? (opts?.paidCents ?? null) : null,
        partialReason: status === "partial" ? (opts?.partialReason?.trim() ?? null) : null,
        paymentReference: opts?.paymentReference ?? null,
        notes: opts?.notes ?? null,
        updatedAt: new Date(),
      })
      .where(eq(subscriptionMonths.id, id))
    revalidatePath("/admin")
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Update failed" }
  }
}

// ---------------------------------------------------------------------------
// Bulk mark months for an enrollment as paid (e.g. lump sum)
// ---------------------------------------------------------------------------

export async function bulkMarkPaid(
  ids: number[],
  paymentReference?: string,
): Promise<{ ok: boolean; error?: string }> {
  try {
    await requireAdmin()
    if (ids.length === 0) return { ok: true }

    const enrollmentRows = await db
      .selectDistinct({ enrollmentId: subscriptionMonths.enrollmentId })
      .from(subscriptionMonths)
      .where(inArray(subscriptionMonths.id, ids))
    for (const r of enrollmentRows) {
      await redeemPendingVoucherForEnrollment(r.enrollmentId)
    }

    await db
      .update(subscriptionMonths)
      .set({
        status: "paid",
        paidAt: new Date(),
        paymentReference: paymentReference ?? null,
        updatedAt: new Date(),
      })
      .where(inArray(subscriptionMonths.id, ids))
    revalidatePath("/admin")
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Bulk update failed" }
  }
}

// ---------------------------------------------------------------------------
// Auto-mark month paid from Netcash webhook (called internally, no auth check)
// ---------------------------------------------------------------------------

export async function autoMarkMonthPaidFromWebhook(
  enrollmentId: number,
  amountCents: number,
  paymentReference: string,
): Promise<void> {
  const now = new Date()
  const year = now.getFullYear()
  const month = now.getMonth() + 1

  // Try current month first, fall back to earliest outstanding
  const existing = await db
    .select()
    .from(subscriptionMonths)
    .where(
      and(
        eq(subscriptionMonths.enrollmentId, enrollmentId),
        eq(subscriptionMonths.status, "outstanding"),
      )
    )
    .orderBy(asc(subscriptionMonths.year), asc(subscriptionMonths.month))
    .limit(12)

  // Prefer the current calendar month if it is outstanding
  const currentMonthRow = existing.find((r) => r.year === year && r.month === month)
  const targetRow = currentMonthRow ?? existing[0]

  if (!targetRow) {
    // No outstanding month found ��� insert one for current month and mark paid
    await db
      .insert(subscriptionMonths)
      .values({
        enrollmentId,
        year,
        month,
        amountCents,
        status: "paid",
        paymentReference,
        paidAt: now,
      })
      .onConflictDoNothing()
    return
  }

  await db
    .update(subscriptionMonths)
    .set({
      status: "paid",
      paidAt: now,
      paymentReference,
      amountCents,
      updatedAt: now,
    })
    .where(eq(subscriptionMonths.id, targetRow.id))
}

// MONTH_NAMES, BILLING_START_YEAR/MONTH/END_MONTH, getMonthLabel, formatMonth
// are all exported from lib/billing-utils.ts — import from there in UI code.
