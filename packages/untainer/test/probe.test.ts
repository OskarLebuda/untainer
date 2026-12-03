import { expect, test } from "vite-plus/test";
import { parseProbe } from "../src/core/probe.ts";

test.each([
  ["tcp:5432", { type: "tcp", port: 5432 }],
  ["http:8080", { type: "http", port: 8080, path: "/" }],
  ["http:8080/health?full=1", { type: "http", port: 8080, path: "/health?full=1" }],
  ["exec:pg_isready  -U postgres", { type: "exec", command: ["pg_isready", "-U", "postgres"] }],
])("parses %s", (text, probe) => {
  expect(parseProbe(text)).toEqual(probe);
});

test.each([
  "tcp",
  "tcp:",
  "tcp:0",
  "tcp:70000",
  "tcp:80x",
  "http:/health",
  "exec:",
  "exec:   ",
  "grpc:50051",
])("rejects %s with ERR_PROBE", (text) => {
  expect(() => parseProbe(text)).toThrow(expect.objectContaining({ code: "ERR_PROBE" }));
});
