/**
 * local-worker.ts — el hilo del motor local: acá vive `sherpa-onnx-node`.
 *
 * Por qué un worker: en el hilo principal la decodificación bloquea el event loop y el
 * overlay se congela ~0,55 s por cada 12 s de audio (y más con audios largos). En un
 * worker, el overlay sigue dibujando la onda y el texto en vivo mientras el modelo
 * decodifica.
 *
 * Este archivo es sólo el cableado: el protocolo está en `local-worker-protocol.ts` y el
 * binding en `sherpa.ts`, para que el ciclo de vida se pueda testear con un backend falso.
 * Si el binding o el modelo fallan, el error vuelve como mensaje y el cliente degrada al
 * camino en proceso: pi nunca se rompe por el worker.
 */

import { isMainThread, parentPort } from "node:worker_threads";

import { iniciarWorker, type MotorWorkerBackend } from "./local-worker-protocol.ts";
import type { ModeloLocal } from "./local.ts";
import { cargarModuloSherpa, crearReconocedor, decodificarMuestras, type ReconocedorSherpa } from "./sherpa.ts";

let recognizer: ReconocedorSherpa = null;

const backendSherpa: MotorWorkerBackend = {
  cargar(modelo: ModeloLocal, directorio: string, idioma: string): void {
    if (recognizer) return;
    const sherpa = cargarModuloSherpa();
    recognizer = crearReconocedor(sherpa, modelo, directorio, idioma);
  },
  decodificar(muestras: Float32Array): string {
    if (!recognizer) throw new Error("el modelo local no está cargado en el worker");
    return decodificarMuestras(recognizer, muestras);
  },
  liberar(): void {
    // Soltar la referencia alcanza para que el GC libere la memoria nativa del modelo
    // (~930 MB con parakeet); el worker sigue vivo para volver a cargar sin pagar el
    // arranque del hilo y el binding.
    recognizer = null;
  },
};

if (!isMainThread && parentPort) {
  iniciarWorker(backendSherpa);
}
