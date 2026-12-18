// Worker falso para los tests: habla el protocolo real sin cargar sherpa-onnx-node.
import { iniciarWorker } from "../../src/extension/local-worker-protocol.ts";

let cargado = false;
let clave = "";
let liberaciones = 0;

const backend = {
  cargar(modelo, directorio, idioma) {
    if (modelo.alias === "roto") throw new Error("falla de carga a propósito");
    clave = `${modelo.alias}|${directorio}|${idioma}`;
    cargado = true;
  },
  decodificar(muestras) {
    if (!cargado) throw new Error("el modelo local no está cargado en el worker");
    if (muestras.length === 3) throw new Error("falla de decodificación a propósito");
    const primera = muestras.length ? Number(muestras[0]).toFixed(3) : "vacio";
    return `modelo:${clave}:${muestras.length}:${primera}:liberaciones=${liberaciones}`;
  },
  liberar() {
    cargado = false;
    clave = "";
    liberaciones += 1;
  },
};

iniciarWorker(backend);
