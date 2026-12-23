// Worker wrapper around the land generator.

import { generateLand } from "./landgen.js";

self.onmessage = (ev) => {
    const { data, rivers } = generateLand(ev.data.seed);
    self.postMessage({ data, rivers }, [data.buffer, rivers.buffer]);
};
