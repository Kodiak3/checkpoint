import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { reset, sqlite, env } from "./d1.mjs";
import { importCsv, reconcileBalance, recordTransaction, saveCommitment, toggleBill, getFinanceSnapshot } from "../lib/finance.ts";
import { isIsoDate, monthlyBaseline, reservedTotal } from "../lib/finance-rules.ts";
import { parseBankCsv } from "../lib/csv.ts";
import { POST } from "../app/api/finance/route.ts";

beforeEach(reset);
const row = (overrides = {}) => ({ date: "09/12/2026", amountPence: -1234, description: "Shop", ...overrides });

test("CSV supports BOM, reordered columns, extra columns, quotes and multiline memos", () => {
  assert.deepEqual(parseBankCsv('\uFEFFMemo,Date,Amount,Balance\r\n"Shop, \"\"hello\"\"\r\nworld",09/12/2026,-12.34,100\r\n'), [row({ description: 'Shop, "hello" world' })]);
});

test("CSV rejects invalid dates, amounts, malformed rows and truncated files", () => {
  for (const text of [
    'Date,Amount,Memo\n31/02/2026,-1,Shop',
    'Date,Amount,Memo\n09/12/2026,-1.005,Shop',
    'Date,Amount,Memo\n09/12/2026,1e3,Shop',
    'Date,Amount,Memo\n09/12/2026,-1,"Shop',
    'Date,Amount,Memo\n09/12/2026,-1,Shop,extra',
    'Date,Date,Amount,Memo\n09/12/2026,09/12/2026,-1,Shop',
  ]) assert.throws(() => parseBankCsv(text));
  assert.equal(isIsoDate("2024-02-29"), true);
  assert.equal(isIsoDate("2026-02-29"), false);
});

test("CSV preview and commit count unique records, normalize dates and preserve balance", async () => {
  await reconcileBalance(10000);
  const records = [row({ date: "9/12/2026" }), row(), row({ amountPence: 2000, description: "Wages" })];
  const preview = await importCsv(records, false);
  assert.deepEqual(preview, { totalRows: 3, newRows: 2, duplicateRows: 1, newIncomePence: 2000, newSpendingPence: 1234, netPence: 766 });
  const { snapshot, ...summary } = await importCsv(records, true);
  assert.deepEqual(summary, preview);
  assert.equal(snapshot.state.balancePence, 10000);
  assert.equal((await importCsv(records, true)).newRows, 0);
});

test("CSV recognizes hashes written by the previous unpadded-date importer", async () => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("9/12/2026|-1234|SHOP"));
  const id = `csv-${Buffer.from(digest).toString("hex")}`;
  sqlite.prepare("INSERT INTO transactions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(id, "2026-12-09", "9/12/2026", -1234, "Shop", "Other", "csv", "now");
  assert.equal((await importCsv([row()], false)).newRows, 0);
});

test("CSV handles 2000 rows within D1 parameter limits and rejects oversized or invalid API payloads", async () => {
  assert.equal((await importCsv(Array.from({ length: 2000 }, (_, i) => row({ description: `Shop ${i}` })), true)).newRows, 2000);
  for (const records of [Array(2001).fill(row()), [row(), null], [row({ date: "31/02/2026" })]]) {
    const response = await POST(new Request("http://localhost/api/finance", { method: "POST", body: JSON.stringify({ action: "csv-commit", records }) }));
    assert.equal(response.status, 400);
  }
});

test("CSV commit reports only rows actually inserted when another import wins the race", async () => {
  env.DB.beforeBatch = () => importCsv([row()], true);
  const summary = await importCsv([row()], true);
  assert.equal(summary.newRows, 0);
  assert.equal(summary.duplicateRows, 1);
  assert.equal(summary.netPence, 0);
});

test("reconciliation computes its audit difference after a competing balance update", async () => {
  await reconcileBalance(10000);
  env.DB.beforeBatch = () => recordTransaction({ amountPence: -1000, description: "Receipt" });
  const snapshot = await reconcileBalance(8000);
  assert.equal(snapshot.state.balancePence, 8000);
  assert.equal(snapshot.transactions.filter((item) => item.description === "Balance reconciliation").reduce((sum, item) => sum + item.amountPence, 0), 9000);
  assert.equal(snapshot.transactions.reduce((sum, item) => sum + item.amountPence, 0), 8000);
  const count = snapshot.transactions.length;
  assert.equal((await reconcileBalance(8000)).transactions.length, count);
});

test("failed reconciliation and manual writes roll back balance and audit together", async () => {
  await reconcileBalance(10000);
  sqlite.exec("CREATE TRIGGER fail_balance BEFORE UPDATE ON finance_state BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  await assert.rejects(reconcileBalance(9000));
  await assert.rejects(recordTransaction({ amountPence: -100, description: "Receipt" }));
  const snapshot = await getFinanceSnapshot();
  assert.equal(snapshot.state.balancePence, 10000);
  assert.equal(snapshot.transactions.length, 1);
});

test("concurrent bill postings debit once and reversing restores the original amount", async () => {
  await reconcileBalance(10000);
  const snapshot = await saveCommitment({ name: "Bill", amountPence: 1000, reserved: true });
  const id = snapshot.bills[0].id;
  await Promise.all([toggleBill(id, true), toggleBill(id, true)]);
  assert.equal((await getFinanceSnapshot()).state.balancePence, 9000);
  await assert.rejects(saveCommitment({ id, name: "Bill", amountPence: 2000 }), /Reverse the posting/);
  const saved = await saveCommitment({ id, name: "Bill", amountPence: 1000, reserved: true });
  assert.equal(saved.bills[0].reserved, false);
  assert.equal((await toggleBill(id, false)).state.balancePence, 10000);
});

test("bill failure rolls back status, reserve, balance and activity", async () => {
  await reconcileBalance(10000);
  const { bills } = await saveCommitment({ name: "Bill", amountPence: 1000, reserved: true });
  sqlite.exec("CREATE TRIGGER fail_bill BEFORE UPDATE ON bills BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  await assert.rejects(toggleBill(bills[0].id, true));
  const snapshot = await getFinanceSnapshot();
  assert.equal(snapshot.state.balancePence, 10000);
  assert.equal(snapshot.bills[0].status, "due");
  assert.equal(snapshot.bills[0].reserved, true);
  assert.equal(snapshot.transactions.length, 1);
});

test("reserve totals exclude inactive and posted bills; monthly baseline weights frequencies", () => {
  const bill = { active: true, reserved: true, status: "due", amountPence: 1200, normalAmountPence: null, frequency: "monthly" };
  assert.equal(reservedTotal([bill, { ...bill, active: false }, { ...bill, status: "paid" }]), 1200);
  assert.equal(monthlyBaseline([bill, { ...bill, frequency: "weekly" }, { ...bill, frequency: "quarterly" }, { ...bill, frequency: "yearly" }, { ...bill, frequency: "one-off" }, { ...bill, active: false }]), 6900);
});
