const frame = (functionName: string) => ({ functionName, url: "", lineNumber: 0, columnNumber: 0, scriptId: "0" });
const MiB = 1024 * 1024;

const head = { id: 1, callFrame: frame("(root)"), selfSize: 0, children: [
  { id: 2, callFrame: frame("keep"), selfSize: 2 * MiB, children: [] },
] };

export const sampledHeapProfile = { head, samples: [{ nodeId: 2, size: 2 * MiB, ordinal: 1 }] };

export const orphanSampleHeapProfile = {
  head, samples: [{ nodeId: 2, size: 2 * MiB, ordinal: 1 }, { nodeId: 3, size: MiB, ordinal: 621 }],
};

export const duplicateOrdinalHeapProfile = {
  head, samples: [{ nodeId: 2, size: MiB, ordinal: 1 }, { nodeId: 2, size: MiB, ordinal: 1 }],
};

export const orphanAndDuplicateHeapProfile = {
  head, samples: [{ nodeId: 2, size: MiB, ordinal: 1 }, { nodeId: 2, size: MiB, ordinal: 1 }, { nodeId: 3, size: MiB, ordinal: 621 }],
};

export const orphanSharingOrdinalHeapProfile = {
  head, samples: [{ nodeId: 2, size: 2 * MiB, ordinal: 1 }, { nodeId: 3, size: MiB, ordinal: 1 }],
};

export const orphansSharingOrdinalHeapProfile = {
  head, samples: [{ nodeId: 2, size: 2 * MiB, ordinal: 1 }, { nodeId: 3, size: MiB, ordinal: 621 }, { nodeId: 4, size: MiB, ordinal: 621 }],
};
