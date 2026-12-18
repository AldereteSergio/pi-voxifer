/**
 * sherpa.ts — el binding `sherpa-onnx-node` y cómo se le da audio.
 *
 * Vive aparte de `local.ts` porque ahora lo usan DOS lugares: el motor en el hilo
 * principal (respaldo si el worker falla) y el worker (`local-worker.ts`). Duplicar
 * `crearReconocedor` en los dos lados es cómo se termina cargando el modelo con
 * parámetros distintos según por dónde entró el dictado.
 *
 * Todo lo de acá es síncrono y sin estado propio: recibe el binding, el modelo y las
 * muestras, y devuelve texto. El que guarda el reconocedor es quien llama.
 */

import { createRequire } from "node:module";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import type { ModeloLocal } from "./local.ts";

/** El binding es `any` a propósito: sus tipos no vienen con el paquete opcional. */
export type ReconocedorSherpa = any;

/**
 * Carga `sherpa-onnx-node` sin romper el arranque si no está.
 * Carga tolerante (no perezosa): si el binding no existe para esta plataforma, el motor
 * local no se ofrece y el resto de la extensión sigue viva. El que es perezoso es el
 * modelo, no el módulo.
 */
export function cargarModuloSherpa(): any {
  // `createRequire` porque esto se carga como ESM; `typeof require` cubre el caso de que
  // algún día el archivo se evalúe como CJS.
  const requerir =
    typeof require === "function" ? require : createRequire(import.meta.url);
  return requerir("sherpa-onnx-node");
}

export function crearReconocedor(
  sherpa: any,
  modelo: ModeloLocal,
  dir: string,
  idioma: string,
): ReconocedorSherpa {
  const base = { featConfig: { sampleRate: 16_000, featureDim: 80 } };

  if (modelo.tipo === "parakeet") {
    return new sherpa.OfflineRecognizer({
      ...base,
      modelConfig: {
        transducer: {
          encoder: join(dir, "encoder.int8.onnx"),
          decoder: join(dir, "decoder.int8.onnx"),
          joiner: join(dir, "joiner.int8.onnx"),
        },
        tokens: join(dir, "tokens.txt"),
        modelType: "nemo_transducer",
        numThreads: 4,
        provider: "cpu",
        debug: 0,
      },
    });
  }

  const archivos = readdirSync(dir);
  const encoder = archivos.find((n) => /encoder\.int8\.onnx$/.test(n)) ?? archivos.find((n) => /encoder.*\.onnx$/.test(n));
  const decoder = archivos.find((n) => /decoder\.int8\.onnx$/.test(n)) ?? archivos.find((n) => /decoder.*\.onnx$/.test(n));
  const tokens = archivos.find((n) => /tokens\.txt$/.test(n));
  if (!encoder || !decoder || !tokens) throw new Error(`modelo whisper incompleto en ${dir}`);
  // El binding de Node es config-based (no hay `fromWhisper`): el modelo se declara
  // dentro de `modelConfig.whisper`.
  return new sherpa.OfflineRecognizer({
    ...base,
    modelConfig: {
      whisper: {
        encoder: join(dir, encoder),
        decoder: join(dir, decoder),
        language: idioma,
        task: "transcribe",
      },
      tokens: join(dir, tokens),
      numThreads: 4,
      provider: "cpu",
      debug: 0,
    },
  });
}

/** PCM int16 little-endian → muestras float32 normalizadas (-1..1) para el reconocedor. */
export function pcmAfloat32(pcm: Buffer): Float32Array {
  const muestras = new Float32Array(pcm.length >> 1);
  for (let i = 0; i < muestras.length; i++) muestras[i] = pcm.readInt16LE(i * 2) / 32768;
  return muestras;
}

/**
 * Un tramo de PCM int16 por índice de muestra (no de byte). Se usa para decodificar
 * solo la ventana que crece en los parciales, sin copiar todo el dictado cada vez.
 */
export function muestrasDePcm(pcm: Buffer, desdeMuestra = 0, hastaMuestra?: number): Float32Array {
  const total = pcm.length >> 1;
  const desde = Math.max(0, Math.min(total, Math.floor(desdeMuestra)));
  const hasta = Math.max(desde, Math.min(total, Math.floor(hastaMuestra ?? total)));
  const muestras = new Float32Array(hasta - desde);
  for (let i = 0; i < muestras.length; i++) {
    muestras[i] = pcm.readInt16LE((desde + i) * 2) / 32768;
  }
  return muestras;
}

/** Decodifica muestras float32 a 16 kHz con un reconocedor ya cargado. */
export function decodificarMuestras(recognizer: ReconocedorSherpa, muestras: Float32Array): string {
  const flujo = recognizer.createStream();
  flujo.acceptWaveform({ samples: muestras, sampleRate: 16_000 });
  recognizer.decode(flujo);
  return String(recognizer.getResult(flujo).text ?? "").trim();
}
