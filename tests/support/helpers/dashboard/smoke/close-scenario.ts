export async function closeScenario(page: { close(): Promise<void> }, server: { close(): Promise<void> }): Promise<void> {
  try { await page.close(); }
  finally { await server.close(); }
}
