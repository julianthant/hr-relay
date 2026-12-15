export async function closeScenario(page: { close(): Promise<void> }, server: { close(): Promise<void> }): Promise<void> {
  await page.close();
  await server.close();
}
