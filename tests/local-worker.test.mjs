import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { test } from "node:test";

import { MotorLocalWorker } from "../src/extension/local-worker-cliente.ts";
import { bindingDisponible } from "../src/extension/local.ts";

const MODELO = { alias: "falso", tipo: "parakeet", archivo: "falso", mb: 0, nota: "test" };
const URL_WORKER_FALSO = new URL("./fixtures/worker-falso.mjs", import.meta.url);
const URL_WORKER_REAL = new URL("../src/extension/local-worker.ts", import.meta.url);

function pcmDeMuestras(valores) {
  const b = Buffer.alloc(valores.length * 2);
  valores.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

function respaldoFalso() {
  const estado = { cargas: 0, transcripciones: 0, liberaciones: 0, cargado: false };
  return {
    estado,
    cargar() {
      estado.cargas++;
      estado.cargado = true;
    },
    transcribir(pcm) {
      estado.transcripciones++;
      return `respaldo:${pcm.length}`;
    },
    liberar() {
      estado.liberaciones++;
      estado.cargado = false;
    },
  };
}

test("worker: carga perezosa, decodifica, libera y vuelve a cargar", async () => {
  let creados = 0;
  const motor = new MotorLocalWorker(MODELO, "/tmp/modelo", {
    idioma: "es",
    crearWorker: () => {
      creados++;
      return new Worker(URL_WORKER_FALSO);
    },
  });
  assert.equal(creados, 0, "el worker no se crea hasta el primer uso");
  assert.equal(motor.cargado, false);

  await motor.cargar();
  assert.equal(creados, 1);
  assert.equal(motor.cargado, true);
  assert.equal(motor.usandoRespaldo, false);

  const texto = await motor.transcribir(pcmDeMuestras([3277, -3277]));
  assert.equal(texto, "modelo:falso|/tmp/modelo|es:2:0.100:liberaciones=0");

  await motor.liberar();
  assert.equal(motor.cargado, false);

  await motor.cargar();
  assert.equal(creados, 1, "reusa el mismo worker");
  const texto2 = await motor.transcribir(pcmDeMuestras([1638, 0]));
  assert.equal(texto2, "modelo:falso|/tmp/modelo|es:2:0.050:liberaciones=1");

  motor.terminar();
});

test("worker: si falla la carga, degrada al respaldo en proceso", async () => {
  const respaldo = respaldoFalso();
  const motor = new MotorLocalWorker({ ...MODELO, alias: "roto" }, "/tmp/modelo", {
    crearWorker: () => new Worker(URL_WORKER_FALSO),
    crearRespaldo: () => respaldo,
  });
  await motor.cargar();
  assert.equal(motor.usandoRespaldo, true);
  assert.equal(motor.cargado, true);
  assert.equal(respaldo.estado.cargas, 1);
  assert.ok(motor.errorDelWorker instanceof Error);
  assert.match(motor.errorDelWorker.message, /falla de carga/);

  const texto = await motor.transcribir(pcmDeMuestras([1, 2]));
  assert.equal(texto, "respaldo:4");
  assert.equal(respaldo.estado.transcripciones, 1);
  motor.terminar();
});

test("worker: si se cae al arrancar, degrada al respaldo", async () => {
  const respaldo = respaldoFalso();
  const motor = new MotorLocalWorker(MODELO, "/tmp/modelo", {
    crearWorker: () => new Worker("process.exit(1);", { eval: true }),
    crearRespaldo: () => respaldo,
  });
  await motor.cargar();
  assert.equal(motor.usandoRespaldo, true);
  assert.equal(motor.cargado, true);
  assert.equal(respaldo.estado.cargas, 1);
  motor.terminar();
});

test("worker: si falla una decodificación, rehace ese dictado en el respaldo", async () => {
  const respaldo = respaldoFalso();
  const motor = new MotorLocalWorker(MODELO, "/tmp/modelo", {
    crearWorker: () => new Worker(URL_WORKER_FALSO),
    crearRespaldo: () => respaldo,
  });
  await motor.cargar();
  assert.equal(motor.usandoRespaldo, false);

  // El fixture tira error con 3 muestras.
  const texto = await motor.transcribir(pcmDeMuestras([1, 2, 3]));
  assert.equal(texto, "respaldo:6");
  assert.equal(motor.usandoRespaldo, true);
  assert.equal(respaldo.estado.cargas, 1);
  assert.equal(respaldo.estado.transcripciones, 1);

  const texto2 = await motor.transcribir(pcmDeMuestras([4, 5]));
  assert.equal(texto2, "respaldo:4");
  assert.equal(respaldo.estado.transcripciones, 2);
  motor.terminar();
});

test("worker: terminar rechaza pedidos pendientes y no cuelga el proceso", async () => {
  const motor = new MotorLocalWorker(MODELO, "/tmp/modelo", {
    crearWorker: () => new Worker(URL_WORKER_FALSO),
  });
  await motor.cargar();
  motor.terminar();
  await assert.rejects(() => motor.transcribir(pcmDeMuestras([1])));
});

test("worker real: sin binding no rompe, devuelve error de carga", async (t) => {
  if (bindingDisponible()) {
    t.skip("hay binding sherpa-onnx-node: este test cubre el caso sin binario");
    return;
  }
  // En un equipo sin binario sherpa-onnx-node (como este teléfono) el worker real debe
  // cargar el módulo, contestar el error y dejar que el cliente degrade (acá sin respaldo
  // inyectado, el respaldo MotorLocal también falla con un error claro).
  const motor = new MotorLocalWorker(MODELO, "/tmp/modelo-inexistente", {
    crearWorker: () => new Worker(URL_WORKER_REAL),
  });
  await assert.rejects(() => motor.cargar());
  assert.equal(motor.cargado, false);
  motor.terminar();
});
