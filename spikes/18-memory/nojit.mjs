// unkernel with the JIT off (interpreter only), for comparing what the JIT costs in memory. The
// page maps "unkernel" here when it is opened with ?jit=0.
export * from '/node_modules/.pnpm/unkernel@0.3.0-261202-b033dc7/node_modules/unkernel/dist/web.mjs';
import { createKernel as create } from '/node_modules/.pnpm/unkernel@0.3.0-261202-b033dc7/node_modules/unkernel/dist/web.mjs';
export const createKernel = (options) => create({ ...options, jit: false });
