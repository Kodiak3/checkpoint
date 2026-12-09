export const MAX_CSV_ROWS = 2000;
export type CsvRecord = { date: string; amountPence: number; description: string };

export function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function csvIsoDate(value: string) {
  const match = value.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) throw new Error("Enter valid CSV dates in DD/MM/YYYY format.");
  const iso = `${match[3]}-${match[2].padStart(2, "0")}-${match[1].padStart(2, "0")}`;
  if (!isIsoDate(iso)) throw new Error("Enter valid CSV dates in DD/MM/YYYY format.");
  return iso;
}

export function validateCsvRecords(value: unknown): CsvRecord[] {
  if (!Array.isArray(value) || !value.length) throw new Error("No bank transactions were found.");
  if (value.length > MAX_CSV_ROWS) throw new Error(`Import at most ${MAX_CSV_ROWS} transactions at a time.`);
  return value.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error(`Invalid CSV transaction at row ${index + 1}.`);
    const { date, amountPence, description } = item;
    if (typeof date !== "string" || typeof amountPence !== "number" || !Number.isInteger(amountPence) || amountPence === 0 || Math.abs(amountPence) > 100_000_000 || typeof description !== "string" || !description.trim() || description.trim().length > 240) {
      throw new Error(`Invalid CSV transaction at row ${index + 1}.`);
    }
    csvIsoDate(date);
    return { date: date.trim(), amountPence, description: description.trim() };
  });
}

type Reserve = { active: boolean; reserved: boolean; status: string; amountPence: number };
export function isReservedCommitment(bill: Reserve) {
  return bill.active && bill.reserved && bill.status !== "paid";
}
export function reservedTotal(bills: Reserve[]) {
  return bills.filter(isReservedCommitment).reduce((sum, bill) => sum + bill.amountPence, 0);
}

// Convert normal recurring charges to a monthly average, rounding only the total.
export function monthlyBaseline(bills: { active: boolean; frequency: string; normalAmountPence: number | null; amountPence: number }[]) {
  const factors: Record<string, number> = { weekly: 52 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 };
  return Math.round(bills.filter((bill) => bill.active).reduce((sum, bill) => sum + (bill.normalAmountPence ?? bill.amountPence) * (factors[bill.frequency] ?? 0), 0));
}
