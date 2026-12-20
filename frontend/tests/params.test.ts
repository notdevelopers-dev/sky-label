// Двійник tests/test_server_params.py: ті самі випадки (tests/params_cases.json), ті самі тексти помилок.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseParams } from "../src/engine/params";

const CASES = JSON.parse(readFileSync(new URL("../../tests/params_cases.json", import.meta.url), "utf8")) as {
  ok: [Record<string, string>, Record<string, unknown>][];
  error: [Record<string, string>, string][];
};

for (const [fields, expected] of CASES.ok)
  test(`розбирає ${JSON.stringify(fields)}`, () => assert.deepEqual(parseParams(fields), expected));

for (const [fields, message] of CASES.error)
  test(`помилка для ${JSON.stringify(fields)}`, () => {
    assert.throws(() => parseParams(fields), (e: Error) => e.message.includes(message), `очікувалось «${message}»`);
  });
