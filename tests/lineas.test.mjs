import assert from "node:assert/strict";
import { test } from "node:test";

import { envolverTexto } from "../src/extension/lineas.ts";

test("envolverTexto parte en líneas y conserva las últimas", () => {
  assert.deepEqual(envolverTexto("uno dos tres cuatro", 9, 2), ["tres", "cuatro"]);
  assert.deepEqual(envolverTexto("", 10, 3), []);
  assert.deepEqual(envolverTexto("una palabra muy larguisima", 8, 3), ["muy", "larguisi", "ma"]);
});
