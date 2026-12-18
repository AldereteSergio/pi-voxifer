import assert from "node:assert/strict";
import { test } from "node:test";

import { leerLiberacionModelo, leerTextoEnVivo, LIBERACION_MIN_DEFAULT } from "../src/extension/config.ts";

test("liberarModeloMin: default 120, acepta 0 (nunca), tope 1440 y avisa inválidos", () => {
  assert.equal(leerLiberacionModelo(undefined).minutos, LIBERACION_MIN_DEFAULT);
  assert.equal(LIBERACION_MIN_DEFAULT, 120);
  assert.equal(leerLiberacionModelo(0).minutos, 0);
  assert.equal(leerLiberacionModelo(45).minutos, 45);
  assert.equal(leerLiberacionModelo(99999).minutos, 1440);
  for (const malo of [-1, "treinta", Number.NaN, {}]) {
    const r = leerLiberacionModelo(malo);
    assert.equal(r.minutos, LIBERACION_MIN_DEFAULT);
    assert.match(r.aviso ?? "", /liberarModeloMin inválido/);
  }
});

test("textoEnVivo: default true y avisa valores no booleanos", () => {
  assert.equal(leerTextoEnVivo(undefined).activo, true);
  assert.equal(leerTextoEnVivo(false).activo, false);
  const r = leerTextoEnVivo("sí");
  assert.equal(r.activo, true);
  assert.match(r.aviso ?? "", /textoEnVivo inválido/);
});
