const frame = (functionName: string, url = "") => ({ functionName, url, lineNumber: 9, columnNumber: 4 });

export const outOfOrderCpuProfile = {
  nodes: [
    { id: 1, callFrame: frame("(root)"), children: [2] },
    { id: 2, callFrame: frame("serve", "file:///checkout/src/backend/serve.ts"), children: [3] },
    { id: 3, callFrame: frame("step", "file:///checkout/src/backend/step.ts") },
  ],
  startTime: 1_000_000, endTime: 1_010_000, samples: [2, 3, 3, 2], timeDeltas: [1000, 4000, -2000, 5000],
};

const traceEvent = (name: string, data: unknown) => ({ name, pid: 41, id: "0x1", tid: 1, ph: "P", cat: "disabled-by-default-v8.cpu_profiler", ts: 5_000_000, args: { data } });
const app = "http://127.0.0.1:5174/src/app.tsx";
const v8TraceNodes = [
  { id: 1, callFrame: { functionName: "(root)", scriptId: 0, codeType: "other" } },
  { id: 2, parent: 1, callFrame: { functionName: "(program)", scriptId: 0, codeType: "other" } },
  { id: 3, parent: 1, callFrame: { functionName: "render", url: app, scriptId: 5, lineNumber: 9, columnNumber: 4, codeType: "JS" } },
  { id: 4, parent: 1, callFrame: { functionName: "render", url: app, scriptId: 5, codeType: "JS" } },
];
const v8Trace = (nodes: readonly object[]) => [
  traceEvent("Profile", { startTime: 5_000_000 }),
  traceEvent("ProfileChunk", { cpuProfile: { nodes, samples: [3, 4, 2, 3] }, lines: [10, 0, 0, 10], timeDeltas: [1000, 2000, -500, 3000] }),
  traceEvent("ProfileChunk", { endTime: 5_010_000 }),
];

export const v8TraceEvents = v8Trace(v8TraceNodes);
export const v8TraceWithTextLine = v8Trace(v8TraceNodes.map(node => node.id === 3 ? { ...node, callFrame: { ...node.callFrame, lineNumber: "9" } } : node));
