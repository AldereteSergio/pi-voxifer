import assert from "node:assert/strict";
import { test } from "node:test";

import { SesionEnVivo } from "../src/extension/en-vivo.ts";

function pcmN(muestras, valor = 1000) {
  const b = Buffer.alloc(muestras * 2);
  for (let i = 0; i < muestras; i++) b.writeInt16LE(valor, i * 2);
  return b;
}

test("SesionEnVivo decodifica cada 500 ms implícitos (paso manual) y estabiliza", async () => {
  const guion = ["hola", "hola mundo", "hola mundo cruel"];
  const llamadas = [];
  const mostrados = [];
  const sesion = new SesionEnVivo({
    decodificar: async (muestras) => {
      llamadas.push(muestras.length);
      return guion[llamadas.length - 1] ?? "hola mundo cruel";
    },
    alParcial: (texto) => mostrados.push(texto),
    minimoMuestras: 1600,
  });

  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0], 1600);
  assert.equal(mostrados.at(-1), "hola");

  // Sin audio nuevo no se vuelve a decodificar.
  await sesion.paso();
  assert.equal(llamadas.length, 1);

  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas.length, 2);
  assert.equal(llamadas[1], 3200);
  assert.equal(mostrados.at(-1), "hola mundo");

  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas.length, 3);
  assert.equal(mostrados.at(-1), "hola mundo cruel");

  sesion.detener();
  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas.length, 3);
});

test("SesionEnVivo no decodifica antes del mínimo de audio", async () => {
  let llamadas = 0;
  const sesion = new SesionEnVivo({
    decodificar: async () => {
      llamadas++;
      return "hola";
    },
    alParcial: () => {},
    minimoMuestras: 3200,
  });
  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas, 0);
  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas, 1);
});

test("SesionEnVivo fija el prefijo en un punto quieto cuando el audio supera la ventana", async () => {
  const fo = {
    decodificar: async (muestras) => {
      fo.llamadas.push(muestras.length);
      return fo.textos.shift() ?? "otra";
    },
    llamadas: [],
    textos: ["parte vieja", "parte nueva"],
    alParcial: (texto) => fo.mostrados.push(texto),
    mostrados: [],
    minimoMuestras: 1600,
    ventanaMuestras: 3200,
    corteDesdeFinMuestras: 1600,
    corteHastaFinMuestras: 0,
  };
  const sesion = new SesionEnVivo(fo);
  // Tres chunks de 1600: el audio supera la ventana de 3200 y el corte cae en 3200.
  sesion.agregar(pcmN(1600, 100));
  sesion.agregar(pcmN(1600, 110));
  sesion.agregar(pcmN(1600, 120));
  await sesion.paso();
  assert.deepEqual(fo.llamadas, [3200, 1600]);
  assert.match(fo.mostrados.at(-1), /parte vieja/);
  assert.match(fo.mostrados.at(-1), /parte nueva/);

  // El próximo parcial decodifica sólo el audio nuevo más el tramo posterior al corte.
  fo.textos.push("otra cosa");
  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(fo.llamadas.at(-1), 3200);
  assert.match(fo.mostrados.at(-1), /otra cosa/);
});

test("SesionEnVivo se apaga si un parcial falla y no vuelve a decodificar", async () => {
  let llamadas = 0;
  let fallas = 0;
  const sesion = new SesionEnVivo({
    decodificar: async () => {
      llamadas++;
      throw new Error("falla el modelo");
    },
    alParcial: () => {},
    alFallar: () => fallas++,
    minimoMuestras: 1600,
  });
  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas, 1);
  assert.equal(fallas, 1);
  assert.equal(sesion.activa, false);

  sesion.agregar(pcmN(1600));
  await sesion.paso();
  assert.equal(llamadas, 1);
  assert.equal(fallas, 1);
});

test("SesionEnVivo ignora respuestas que llegan después de detener", async () => {
  let resolver;
  const mostrados = [];
  const sesion = new SesionEnVivo({
    decodificar: () => new Promise((r) => (resolver = r)),
    alParcial: (t) => mostrados.push(t),
    minimoMuestras: 1600,
  });
  sesion.agregar(pcmN(1600));
  const ciclo = sesion.paso();
  sesion.detener();
  resolver("texto tarde");
  await ciclo;
  assert.deepEqual(mostrados, []);
});
