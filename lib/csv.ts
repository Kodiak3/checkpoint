import { validateCsvRecords, type CsvRecord } from "./finance-rules";

function csvCells(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false, closedQuote = false;
  const finishCell = () => { row.push(cell); cell = ""; closedQuote = false; };
  const finishRow = () => { finishCell(); if (row.some((value) => value.trim())) rows.push(row); row = []; };
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (char === '"') { quoted = false; closedQuote = true; }
      else cell += char;
    } else if (char === ",") finishCell();
    else if (char === "\r" || char === "\n") { if (char === "\r" && text[i + 1] === "\n") i++; finishRow(); }
    else if (char === '"' && !cell && !closedQuote) quoted = true;
    else {
      if (closedQuote || char === '"') throw new Error("Malformed CSV quoting.");
      cell += char;
    }
  }
  if (quoted) throw new Error("The CSV contains an unclosed quoted field.");
  finishRow();
  return rows;
}

export function parseBankCsv(text: string): CsvRecord[] {
  const [header, ...rows] = csvCells(text);
  if (!header || !rows.length) throw new Error("This CSV does not contain transaction rows.");
  const headers = header.map((cell) => cell.trim().toLowerCase());
  const indexes = ["date", "amount", "memo"].map((name) => {
    if (headers.filter((cell) => cell === name).length !== 1) throw new Error("Expected unique Date, Amount and Memo columns.");
    return headers.indexOf(name);
  });
  return validateCsvRecords(rows.map((cells, index) => {
    if (cells.length !== header.length) throw new Error(`CSV row ${index + 2} has the wrong number of columns.`);
    const amount = cells[indexes[1]].trim();
    if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(amount)) throw new Error(`Invalid amount on CSV row ${index + 2}.`);
    const [whole, fraction = ""] = amount.replace(/^[+-]/, "").split(".");
    const amountPence = (Number(whole) * 100 + Number(fraction.padEnd(2, "0"))) * (amount.startsWith("-") ? -1 : 1);
    return { date: cells[indexes[0]].trim(), amountPence, description: cells[indexes[2]].replace(/\s+/g, " ").trim() };
  }));
}
