export function mappingFocusCsv(wide: boolean): string {
  const extraColumns = wide ? 78 : 0;
  const headers = ["Employee ID", "Alternate key", ...Array.from({ length: extraColumns }, (_, column) => `Column ${column + 3}`)];
  const rows = Array.from({ length: wide ? 60 : 2 }, (_, row) => [
    String(10_000_001 + row), `10-${String(101 + row).padStart(6, "0")}`,
    ...Array.from({ length: extraColumns }, (_, column) => `Cell ${row + 1} x ${column + 3}`),
  ]);
  return [headers, ...rows].map(row => row.join(",")).join("\n");
}
