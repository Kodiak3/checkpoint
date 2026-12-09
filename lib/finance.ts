import { desc, eq, sql } from "drizzle-orm";
import { getDb } from "../db";
import { bills, corrections, financeState, transactions } from "../db/schema";
import { csvIsoDate, isIsoDate, validateCsvRecords, type CsvRecord } from "./finance-rules";

export { isIsoDate, type CsvRecord } from "./finance-rules";

export async function seedFinance() {
  const db = getDb(); const now = new Date().toISOString();
  await db.insert(financeState).values({ id: 1, balancePence: 0, anchorDate: now.slice(0, 10), nextPayDate: null, updatedAt: now }).onConflictDoNothing();
}

export async function getFinanceSnapshot(limit = 40) {
  await seedFinance(); const db = getDb();
  const [state] = await db.select().from(financeState).limit(1);
  const billRows = await db.select().from(bills).orderBy(bills.sortOrder);
  const correctionRows = await db.select().from(corrections).orderBy(corrections.sortOrder);
  const activity = await db.select().from(transactions).orderBy(desc(transactions.sortDate), desc(transactions.createdAt)).limit(Math.max(1, Math.min(200, limit)));
  return { state, bills: billRows, corrections: correctionRows, transactions: activity };
}

export async function recordTransaction(input: { amountPence: number; description: string; date?: string; category?: string; source?: string }) {
  await seedFinance(); const db = getDb(); const now = new Date().toISOString(); const date = input.date && isIsoDate(input.date) ? input.date : now.slice(0, 10);
  const categories = ["Everyday spending", "Income", "Subscriptions & bills", "Transport", "Health", "Transfers", "Reconciliation", "Other"];
  const category = categories.includes(input.category ?? "") ? input.category! : input.amountPence > 0 ? "Income" : "Everyday spending";
  await db.batch([
    db.insert(transactions).values({ id: `${input.source ?? "manual"}-${crypto.randomUUID()}`, sortDate: date, displayDate: date, amountPence: input.amountPence, description: input.description.trim().slice(0, 120), category, source: input.source ?? "manual", createdAt: now }),
    db.update(financeState).set({ balancePence: sql`${financeState.balancePence} + ${input.amountPence}`, updatedAt: now }).where(eq(financeState.id, 1)),
  ]);
  return getFinanceSnapshot();
}

export async function reconcileBalance(balancePence: number) {
  await seedFinance(); const db = getDb(); const now = new Date().toISOString(); const date = now.slice(0, 10);
  // Calculate the difference inside the batch so concurrent writes cannot make it stale.
  await db.batch([
    db.insert(transactions).select(db.select({
      id: sql<string>`${`reconcile-${crypto.randomUUID()}`}`.as("id"), sortDate: sql<string>`${date}`.as("sort_date"), displayDate: sql<string>`${date}`.as("display_date"),
      amountPence: sql<number>`${balancePence} - ${financeState.balancePence}`.as("amount_pence"),
      description: sql<string>`${"Balance reconciliation"}`.as("description"), category: sql<string>`${"Reconciliation"}`.as("category"), source: sql<string>`${"manual"}`.as("source"), createdAt: sql<string>`${now}`.as("created_at"),
    }).from(financeState).where(sql`${financeState.id} = 1 and ${financeState.balancePence} != ${balancePence}`)),
    db.update(financeState).set({ balancePence, anchorDate: date, updatedAt: now }).where(eq(financeState.id, 1)),
  ]);
  return getFinanceSnapshot();
}

export async function toggleBill(id: string, posted: boolean) {
  await seedFinance(); const db = getDb(); const now = new Date().toISOString(); const [bill] = await db.select().from(bills).where(eq(bills.id, id)).limit(1); if (!bill) throw new Error("Bill not found.");
  const change = posted ? sql`${bills.id} = ${id} and ${bills.status} != 'paid' and ${bills.active} = 1` : sql`${bills.id} = ${id} and ${bills.status} = 'paid'`;
  const movement = sql<number>`${posted ? -1 : 1} * ${bills.amountPence}`;
  // All three statements see the same current bill, with its status changed last.
  await db.batch([
    db.insert(transactions).select(db.select({
      id: sql<string>`${`bill-${crypto.randomUUID()}`}`.as("id"), sortDate: sql<string>`${now.slice(0, 10)}`.as("sort_date"), displayDate: sql<string>`${now.slice(0, 10)}`.as("display_date"),
      amountPence: movement.as("amount_pence"), description: sql<string>`${posted ? "Bill posted: " : "Bill posting reversed: "} || ${bills.name}`.as("description"),
      category: sql<string>`${"Subscriptions & bills"}`.as("category"), source: sql<string>`${"bill"}`.as("source"), createdAt: sql<string>`${now}`.as("created_at"),
    }).from(bills).where(change)),
    db.update(financeState).set({ balancePence: sql`${financeState.balancePence} + coalesce((select ${movement} from ${bills} where ${change}), 0)`, updatedAt: now }).where(eq(financeState.id, 1)),
    db.update(bills).set({ status: posted ? "paid" : "due", reserved: !posted }).where(change),
  ]);
  return getFinanceSnapshot();
}

export type CommitmentInput = { id?: string; name: string; amountPence: number; normalAmountPence?: number | null; timing?: string; dueDate?: string | null; frequency?: string; reserved?: boolean; active?: boolean };
export async function saveCommitment(input: CommitmentInput) {
  await seedFinance(); const db = getDb(); const frequency = ["weekly", "monthly", "quarterly", "yearly", "one-off"].includes(input.frequency ?? "") ? input.frequency! : "monthly"; const dueDate = input.dueDate && isIsoDate(input.dueDate) ? input.dueDate : null;
  const values = { name: input.name.trim().slice(0, 80), amountPence: input.amountPence, normalAmountPence: input.normalAmountPence ?? input.amountPence, timing: (input.timing ?? "").trim().slice(0, 120), dueDate, frequency, reserved: Boolean(input.reserved), active: input.active !== false };
  if (input.id) {
    const [existing] = await db.select().from(bills).where(eq(bills.id, input.id)).limit(1); if (!existing) throw new Error("Commitment not found.");
    const updated = await db.update(bills).set({ ...values, reserved: sql`case when ${bills.status} = 'paid' then 0 else ${values.reserved ? 1 : 0} end` }).where(sql`${bills.id} = ${input.id} and (${bills.status} != 'paid' or ${bills.amountPence} = ${input.amountPence})`).returning({ id: bills.id });
    if (!updated.length) throw new Error("Reverse the posting before changing a posted commitment's amount.");
  }
  else { const [{ maxOrder }] = await db.select({ maxOrder: sql<number>`coalesce(max(${bills.sortOrder}), 0)` }).from(bills); await db.insert(bills).values({ id: `commitment-${crypto.randomUUID()}`, ...values, status: "due", sortOrder: Number(maxOrder) + 1 }); }
  return getFinanceSnapshot();
}

export async function updateNextPayDate(nextPayDate: string | null) { await seedFinance(); const db = getDb(); await db.update(financeState).set({ nextPayDate, updatedAt: new Date().toISOString() }).where(eq(financeState.id, 1)); return getFinanceSnapshot(); }
async function hashRecord(date: string, amountPence: number, description: string) { const bytes = new TextEncoder().encode(`${date}|${amountPence}|${description.trim().replace(/\s+/g, " ").toUpperCase()}`); const digest = await crypto.subtle.digest("SHA-256", bytes); return `csv-${Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("")}`; }
function classify(description: string) { const value = description.toUpperCase(); if (/PAYROLL|SALARY|WAGES/.test(value)) return "Income"; if (/SUBSCRIPTION|DIRECT DEBIT|BILL/.test(value)) return "Subscriptions & bills"; if (/BUS|TRAIN|TRAVEL|TAXI|UBER/.test(value)) return "Transport"; if (/DENTIST|PHARMACY|HEALTH/.test(value)) return "Health"; if (/TRANSFER/.test(value)) return "Transfers"; return "Everyday spending"; }
export async function importCsv(records: CsvRecord[], commit: boolean) {
  const valid = validateCsvRecords(records);
  await seedFinance(); const db = getDb(); const now = new Date().toISOString();
  const prepared = await Promise.all(valid.map(async (row) => {
    const sortDate = csvIsoDate(row.date);
    const [year, month, day] = sortDate.split("-");
    // Keep the original padded DD/MM/YYYY hash format for existing imports.
    const date = `${day}/${month}/${year}`;
    const legacyIds = await Promise.all([...new Set([date, `${Number(day)}/${month}/${year}`, `${day}/${Number(month)}/${year}`, `${Number(day)}/${Number(month)}/${year}`])].map((value) => hashRecord(value, row.amountPence, row.description)));
    return { ...row, date, sortDate, id: await hashRecord(date, row.amountPence, row.description), legacyIds };
  }));
  const existingIds = new Set<string>();
  // A JSON parameter avoids D1's bind and per-invocation query limits for large CSVs.
  const ids = [...new Set(prepared.flatMap((row) => row.legacyIds))];
  const existing = await db.select({ id: transactions.id }).from(transactions).where(sql`${transactions.id} in (select value from json_each(${JSON.stringify(ids)}))`);
  existing.forEach((row) => existingIds.add(row.id));
  const seen = new Set<string>();
  const fresh = prepared.filter((row) => {
    if (row.legacyIds.some((id) => existingIds.has(id)) || seen.has(row.id)) return false;
    seen.add(row.id); return true;
  });
  let added = fresh;
  if (commit && fresh.length) {
    const values = fresh.map((row) => ({ id: row.id, sortDate: row.sortDate, displayDate: row.date, amountPence: row.amountPence, description: row.description, category: classify(row.description), source: "csv", createdAt: now }));
    const insert = db.insert(transactions).select(db.select({
      id: sql<string>`json_extract(value, '$.id')`.as("id"), sortDate: sql<string>`json_extract(value, '$.sortDate')`.as("sort_date"), displayDate: sql<string>`json_extract(value, '$.displayDate')`.as("display_date"),
      amountPence: sql<number>`json_extract(value, '$.amountPence')`.as("amount_pence"), description: sql<string>`json_extract(value, '$.description')`.as("description"),
      category: sql<string>`json_extract(value, '$.category')`.as("category"), source: sql<string>`json_extract(value, '$.source')`.as("source"), createdAt: sql<string>`json_extract(value, '$.createdAt')`.as("created_at"),
    }).from(sql`json_each(${JSON.stringify(values)})`).where(sql`true`)).onConflictDoNothing().returning({ id: transactions.id });
    const [inserted] = await db.batch([insert]);
    const insertedIds = new Set(inserted.map((row) => row.id));
    added = fresh.filter((row) => insertedIds.has(row.id));
  }
  const summary = { totalRows: prepared.length, newRows: added.length, duplicateRows: prepared.length - added.length, newIncomePence: added.filter((row) => row.amountPence > 0).reduce((sum, row) => sum + row.amountPence, 0), newSpendingPence: added.filter((row) => row.amountPence < 0).reduce((sum, row) => sum - row.amountPence, 0), netPence: added.reduce((sum, row) => sum + row.amountPence, 0) };
  return commit ? { ...summary, snapshot: await getFinanceSnapshot() } : summary;
}
