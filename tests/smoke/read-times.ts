import type { Page } from "@playwright/test";

const now = () => performance.timeOrigin + performance.now();

export function logServerStep(label: string): void {
  console.log(`[DEBUG-a4f2] ${now().toFixed(1)} server ${label}`);
}

export function recordStreamTimes(page: Page) {
  return page.evaluateHandle(() => {
    const lines: string[] = [];
    const note = (text: string) => {
      lines.push(`[DEBUG-a4f2] ${(performance.timeOrigin + performance.now()).toFixed(1)} browser ${text}`);
    };
    const original = window.fetch.bind(window);
    const readChunks = async (response: Response) => {
      const reader = response.clone().body?.getReader();
      for (;;) {
        const chunk = await reader?.read();
        if (chunk === undefined || chunk.done) return;
        note(`chunk ${chunk.value.length} ${new TextDecoder().decode(chunk.value).slice(0, 80).replaceAll("\n", " ")}`);
      }
    };
    window.addEventListener("keydown", () => note("keydown"), { capture: true });
    window.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes("/events/v1")) return original(input, init);
      note("request");
      const response = await original(input, init);
      note("headers");
      readChunks(response).catch(() => note("stream closed"));
      return response;
    };
    return lines;
  });
}
