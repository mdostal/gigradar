import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseReadyLine, READY_PREFIX, ServerReadyTimeoutError, waitForReadyLine } from "../server-ready.ts";

const DIRECT = "http://127.0.0.1:41234";
const line = (value: unknown) => READY_PREFIX + JSON.stringify(value);

describe("parseReadyLine", () => {
  it("returns the direct address, not the local name", () => {
    expect(parseReadyLine(line({ url: "http://gigradar.localhost", direct: DIRECT, named: true, name: "gigradar" }))).toBe(DIRECT);
  });

  it.each([
    "gigradar: open http://gigradar.localhost",
    `${READY_PREFIX}not json`,
    line({ url: DIRECT }),
    line({ direct: "http://example.com:80" }),
    line({ direct: "http://127.0.0.1:41234@example.com" }),
    `log ${line({ direct: DIRECT })}`,
  ])("ignores %s", (text) => expect(parseReadyLine(text)).toBeNull());
});

describe("waitForReadyLine", () => {
  it("finds the line between other output, even when it arrives in pieces", async () => {
    const stdout = new PassThrough();
    const waiting = waitForReadyLine(stdout, 5000);
    const ready = line({ direct: DIRECT });
    stdout.write(`> next start\n${ready.slice(0, 20)}`);
    stdout.write(`${ready.slice(20)}\nmore output\n`);
    await expect(waiting).resolves.toBe(DIRECT);
  });

  it("leaves the stream flowing for the terminal", async () => {
    const stdout = new PassThrough();
    const seen: string[] = [];
    stdout.on("data", (chunk: Buffer) => seen.push(chunk.toString()));
    const waiting = waitForReadyLine(stdout, 5000);
    stdout.write(`${line({ direct: DIRECT })}\n`);
    await waiting;
    stdout.write("later\n");
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen.at(-1)).toBe("later\n");
  });

  it("gives up with its own error when the server never says it is ready", async () => {
    await expect(waitForReadyLine(new PassThrough(), 50)).rejects.toThrow(ServerReadyTimeoutError);
  });
});
