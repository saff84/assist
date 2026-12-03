import { expect, it, vi } from "vitest";
const files=vi.hoisted(()=>({mkdir:vi.fn(),writeFile:vi.fn(),rename:vi.fn(),readFile:vi.fn(),readdir:vi.fn(),rm:vi.fn()}));
vi.mock("fs/promises",()=>({default:files}));
import { createIntentTrace, saveIntentTrace, listIntentTraces, intentTraceRoot, saveIntentTraceAnswer, getIntentTraceAnswer } from "./intentTrace";
it("stores completed traces atomically and hashes session identifiers",async()=>{
  const trace=createIntentTrace("Как подключить?","website","visitor-session");
  expect(trace.sessionHash).not.toContain("visitor-session");
  expect(createIntentTrace("Другой вопрос","website","visitor-session").sessionHash).toBe(trace.sessionHash);
  expect(createIntentTrace("Другой вопрос","test","visitor-session").sessionHash).not.toBe(trace.sessionHash);
  await saveIntentTrace(trace);
  expect(files.writeFile).toHaveBeenCalledWith(expect.stringContaining(intentTraceRoot),JSON.stringify(trace),"utf8");
  expect(files.rename).toHaveBeenCalledWith(expect.stringContaining(".tmp"),expect.stringContaining(trace.id+".json"));
});

it("limits serialized answers to 16 KiB and removes only older answer files", async () => {
  const id = "9999999999999-abc";
  const older = Array.from({ length: 501 }, (_, index) => `${1000000000000 + index}-abc.json`);
  files.readdir.mockResolvedValue([...older, id + ".json", "active.json.tmp"]);
  files.rm.mockClear();
  const text = ('😀"\\\n').repeat(5000);
  await saveIntentTraceAnswer(id, text);

  const [filename, payload] = files.writeFile.mock.lastCall!;
  expect(filename).toMatch(/answers[\\/]9999999999999-abc\.json\.tmp$/);
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(16 * 1024);
  const answer = JSON.parse(payload);
  expect(answer.truncated).toBe(true);
  expect(text.startsWith(answer.text)).toBe(true);
  expect(answer.text).not.toMatch(/[\uD800-\uDBFF]$/);
  expect(files.rm.mock.calls.map(([file]) => file.split(/[\\/]/).pop())).toEqual([id + ".json.tmp", older[1], older[0]]);

  files.readFile.mockResolvedValueOnce(payload);
  expect(await getIntentTraceAnswer(id)).toEqual(answer);
  files.readFile.mockRejectedValueOnce(Object.assign(new Error("missing"), { code: "ENOENT" }));
  expect(await getIntentTraceAnswer(id)).toBeNull();
});
it("reports only completed request files and supports an empty statistics directory",async()=>{
  files.readdir.mockRejectedValueOnce(Object.assign(new Error("missing"),{code:"ENOENT"}));
  expect(await listIntentTraces()).toEqual([]);
  const trace=createIntentTrace("Вопрос","test");
  files.readdir.mockResolvedValue([trace.id+".json",trace.id+".json.tmp","unrelated.json"]);
  files.readFile.mockResolvedValue(JSON.stringify(trace));
  expect(await listIntentTraces()).toEqual([trace]);
});
