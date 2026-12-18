/**
 * local-worker-protocol.ts — el contrato entre el hilo de pi y el worker del motor local.
 *
 * Por qué un módulo aparte: el worker real y un worker falso de test tienen que hablar
 * exactamente el mismo protocolo. El test de ciclo de vida (cargar → decodificar →
 * liberar → fallar y degradar) no puede depender de `sherpa-onnx-node`, que en este
 * teléfono no tiene binario; con el backend inyectable, el protocolo se prueba de verdad.
 *
 * El modelo NUNCA viaja en cada dictado: se manda una vez en `cargar` (path y metadatos)
 * y el audio se manda transferible en cada `decodificar`.
 */

import { parentPort } from "node:worker_threads";

import type { ModeloLocal } from "./local.ts";

export type MensajeAlWorker =
  | { tipo: "cargar"; id: number; modelo: ModeloLocal; directorio: string; idioma: string }
  | { tipo: "decodificar"; id: number; muestras: Float32Array }
  | { tipo: "liberar"; id: number };

export type MensajeDelWorker =
  | { tipo: "listo"; id: number }
  | { tipo: "texto"; id: number; texto: string }
  | { tipo: "liberado"; id: number }
  | { tipo: "error"; id: number; mensaje: string };

/** Lo que el worker necesita del motor real o falso. */
export interface MotorWorkerBackend {
  cargar(modelo: ModeloLocal, directorio: string, idioma: string): void | Promise<void>;
  decodificar(muestras: Float32Array): string | Promise<string>;
  liberar(): void | Promise<void>;
}

type Puerto = {
  on(evento: "message", oyente: (dato: unknown) => void): unknown;
  postMessage(mensaje: MensajeDelWorker): void;
};

function mensajeDeError(e: unknown): string {
  return (e as { message?: string })?.message ?? String(e);
}

/**
 * Atiende los mensajes del `parentPort` en orden. Aunque el backend sea síncrono, la
 * cadena serializa promesas: dos mensajes seguidos nunca pisan el estado del motor.
 */
export function iniciarWorker(backend: MotorWorkerBackend, puerto: Puerto | null = null): void {
  const p = puerto ?? (parentPort as unknown as Puerto | null);
  if (!p) throw new Error("iniciarWorker necesita un parentPort o un puerto");
  let cadena: Promise<void> = Promise.resolve();

  const responder = (mensaje: MensajeDelWorker) => {
    try {
      p.postMessage(mensaje);
    } catch {
      /* el hilo principal ya se fue: no hay a quién contestarle */
    }
  };

  const procesar = async (crudo: unknown): Promise<void> => {
    if (!crudo || typeof crudo !== "object") return;
    const msg = crudo as MensajeAlWorker;
    const id = typeof (msg as { id?: unknown }).id === "number" ? (msg as { id: number }).id : -1;
    try {
      switch (msg.tipo) {
        case "cargar":
          await backend.cargar(msg.modelo, msg.directorio, msg.idioma);
          responder({ tipo: "listo", id });
          break;
        case "decodificar": {
          const texto = await backend.decodificar(msg.muestras);
          responder({ tipo: "texto", id, texto: String(texto ?? "") });
          break;
        }
        case "liberar":
          await backend.liberar();
          responder({ tipo: "liberado", id });
          break;
        default:
          responder({
            tipo: "error",
            id,
            mensaje: `mensaje desconocido: ${String((msg as { tipo?: unknown }).tipo)}`,
          });
      }
    } catch (e) {
      responder({ tipo: "error", id, mensaje: mensajeDeError(e) });
    }
  };

  p.on("message", (crudo: unknown) => {
    cadena = cadena.then(() => procesar(crudo));
  });
}
