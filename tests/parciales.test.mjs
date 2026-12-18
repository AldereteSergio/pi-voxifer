import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EstabilizadorParcial,
  alinearFinal,
  clavePalabra,
  cortarRepeticionesCola,
  quitarEtiquetasNoVoz,
  quitarPuntuacionFinal,
} from "../src/extension/parciales.ts";

test("clavePalabra ignora mayúsculas, acentos conserva y puntuación", () => {
  assert.equal(clavePalabra("¡Hola,"), "hola");
  assert.equal(clavePalabra("Canción."), "canción");
  assert.equal(clavePalabra("A2B!"), "a2b");
});

test("quitarEtiquetasNoVoz saca corchetes, paréntesis y asteriscos de ruido", () => {
  assert.equal(quitarEtiquetasNoVoz("[hablando en idioma extranjero] hola mundo"), "hola mundo");
  assert.equal(quitarEtiquetasNoVoz("[BLANK_AUDIO] hola"), "hola");
  assert.equal(quitarEtiquetasNoVoz("(música) hola"), "hola");
  assert.equal(quitarEtiquetasNoVoz("(risas) hola mundo"), "hola mundo");
  assert.equal(quitarEtiquetasNoVoz("*musik* hola"), "hola");
  assert.equal(quitarEtiquetasNoVoz("hola ♪♪ mundo"), "hola mundo");
  assert.equal(quitarEtiquetasNoVoz("(after five) hola"), "(after five) hola");
  assert.equal(quitarEtiquetasNoVoz("*important* hola"), "*important* hola");
  assert.equal(quitarEtiquetasNoVoz("( ( ( hola"), "hola");
});

test("cortarRepeticionesCola corta bucles al final pero no números ni palabras reales", () => {
  assert.equal(cortarRepeticionesCola("a test test test"), "a test");
  assert.equal(cortarRepeticionesCola("hola hola hola"), "hola");
  assert.equal(cortarRepeticionesCola("no no"), "no no");
  assert.equal(cortarRepeticionesCola("the shop the shop the shop the sh"), "the shop");
  assert.equal(cortarRepeticionesCola("cinco cinco cinco cinco"), "cinco cinco cinco cinco");
  assert.equal(cortarRepeticionesCola("llamo al 555 555 555 555"), "llamo al 555 555 555 555");
  assert.equal(cortarRepeticionesCola("hola, mundo mundo mundo,"), "hola, mundo");
});

test("alinearFinal encuentra el fin de lo estable con menos ediciones", () => {
  assert.equal(alinearFinal([], ["hola", "mundo"]), 0);
  assert.equal(alinearFinal(["hola", "mundo"], ["hola", "mundo", "cruel"]), 2);
  assert.equal(alinearFinal(["a", "b"], ["a"]), 1);
  // Empate: gana el que conserva el comienzo de la última cola (y si no, el j más grande).
  assert.equal(alinearFinal(["a", "b"], ["a", "x", "b"], ["b"]), 2);
  assert.equal(alinearFinal(["ana", "vino"], ["ana", "llego", "ayer"]), 2);
});

test("EstabilizadorParcial: dos parciales que coinciden pasan a estables y lo estable no se retira", () => {
  const est = new EstabilizadorParcial();
  assert.equal(est.actualizar("Hola cómo"), "Hola cómo");
  assert.equal(est.palabrasEstables, 0);

  assert.equal(est.actualizar("Hola cómo estás"), "Hola cómo estás");
  assert.equal(est.palabrasEstables, 2);

  assert.equal(est.actualizar("Hola cómo estás bien"), "Hola cómo estás bien");
  assert.equal(est.palabrasEstables, 3);

  // El modelo cambia "bien" por "mal" en la cola: lo estable queda igual.
  const mostrado = est.actualizar("Hola cómo estás mal");
  assert.ok(mostrado.startsWith("Hola cómo estás"));
  assert.equal(est.palabrasEstables, 3);
});

test("EstabilizadorParcial nunca estabiliza la última palabra del parcial", () => {
  const est = new EstabilizadorParcial();
  for (let i = 0; i < 4; i++) {
    assert.equal(est.actualizar("hola"), "hola");
    assert.equal(est.palabrasEstables, 0);
  }
});

test("EstabilizadorParcial limpia ruido y repeticiones antes de estabilizar", () => {
  const est = new EstabilizadorParcial();
  est.actualizar("[hablando en idioma extranjero] hola mundo mundo mundo");
  const mostrado = est.actualizar("Hola mundo");
  assert.equal(mostrado, "Hola mundo");
  // "mundo" no pudo quedar estable en el medio de una repetición; ahora sí.
  assert.equal(est.actualizar("Hola mundo cruel"), "Hola mundo cruel");
  assert.equal(est.palabrasEstables, 2);
  assert.ok(!mostrado.includes("mundo mundo"));
});

test("EstabilizadorParcial compara sin mayúsculas ni puntuación", () => {
  const est = new EstabilizadorParcial();
  est.actualizar("HOLA, MUNDO");
  const mostrado = est.actualizar("hola mundo!");
  assert.equal(mostrado, "hola mundo!");
  assert.equal(est.palabrasEstables, 1);
});

test("quitarPuntuacionFinal limpia el cierre", () => {
  assert.equal(quitarPuntuacionFinal("hola mundo."), "hola mundo");
  assert.equal(quitarPuntuacionFinal("¿qué tal?!"), "¿qué tal");
  assert.equal(quitarPuntuacionFinal("  "), "");
});
