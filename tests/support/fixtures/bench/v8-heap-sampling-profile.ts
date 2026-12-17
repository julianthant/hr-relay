type Frame = { functionName: string; scriptId: string; url?: string; lineNumber?: number; columnNumber?: number };
const frame = ({ functionName, scriptId, url = "", lineNumber = -1, columnNumber = -1 }: Frame) => ({ functionName, scriptId, url, lineNumber, columnNumber });
const script = "file:///checkout/heap-sampling.mjs";

export const heapProfileWithUnsampledNode = {
  head: { id: 1, callFrame: frame({ functionName: "(root)", scriptId: "0" }), selfSize: 0, children: [
    { id: 2, callFrame: frame({ functionName: "", scriptId: "0" }), selfSize: 0, children: [
      { id: 3, callFrame: frame({ functionName: "", scriptId: "95", url: "node:internal/modules/run_main", lineNumber: 190, columnNumber: 40 }), selfSize: 0, children: [
        { id: 4, callFrame: frame({ functionName: "run", scriptId: "70", url: "node:internal/modules/esm/module_job", lineNumber: 642, columnNumber: 11 }), selfSize: 4104, children: [] },
      ] },
      { id: 5, callFrame: frame({ functionName: "", scriptId: "99", url: script, lineNumber: 0, columnNumber: 0 }), selfSize: 4128, children: [
        { id: 9, callFrame: frame({ functionName: "fn", scriptId: "13", url: "node:internal/util", lineNumber: 476, columnNumber: 13 }), selfSize: 0, children: [
          { id: 10, callFrame: frame({ functionName: "Promise", scriptId: "0" }), selfSize: 4160, children: [
            { id: 11, callFrame: frame({ functionName: "", scriptId: "13", url: "node:internal/util", lineNumber: 477, columnNumber: 23 }), selfSize: 0, children: [
              { id: 12, callFrame: frame({ functionName: "post", scriptId: "101", url: "node:inspector", lineNumber: 114, columnNumber: 6 }), selfSize: 7984, children: [] },
            ] },
          ] },
        ] },
        { id: 6, callFrame: frame({ functionName: "buildRows", scriptId: "99", url: script, lineNumber: 5, columnNumber: 18 }), selfSize: 575552, children: [
          { id: 7, callFrame: frame({ functionName: "push", scriptId: "0" }), selfSize: 23568, children: [] },
        ] },
        { id: 125068, callFrame: frame({ functionName: "parseCells", scriptId: "99", url: script, lineNumber: 6, columnNumber: 19 }), selfSize: 201264, children: [] },
      ] },
    ] },
  ] },
  samples: [
    { size: 7984, nodeId: 12, ordinal: 267 }, { size: 4104, nodeId: 4, ordinal: 12 }, { size: 4128, nodeId: 5, ordinal: 31 },
    { size: 4160, nodeId: 10, ordinal: 266 }, { size: 4288, nodeId: 6, ordinal: 58 }, { size: 23568, nodeId: 7, ordinal: 140 },
  ],
};

export const heapProfileWithMissingNodeSample = {
  ...heapProfileWithUnsampledNode, samples: [...heapProfileWithUnsampledNode.samples, { size: 4104, nodeId: 13, ordinal: 32894 }],
};
