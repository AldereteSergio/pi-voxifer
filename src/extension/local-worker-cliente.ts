/**
 * local-worker-cliente.ts — el motor local visto desde el hilo de pi.
 *
 * `MotorLocalWorker` mantiene el worker perezoso (no se crea hasta el primer dictado) y
 * habla el protocolo de `local-worker-protocol.ts` con ids de pedido. Guarda el modelo
 * cargado del lado del worker: el path viaja una vez al cargar, nunca en cada dictado.
 *
 * Si el worker falla (no arranca, se cae, tira error al cargar o al decodificar), el
 * cliente NO rompe el dictado: marca el worker como caído y sigue con un `MotorLocal`
 * en el hilo principal. Es la misma degradación que ya había cuando el binding no está;
 * el worker es una optimización, no un requisito.
 */

import { Worker } from "node:worker_threads";

import { MotorLocal, type ModeloLocal } from "./local.ts";
import type { MensajeAlWorker, MensajeDelWorker } from "./local-worker-protocol.ts";
import { pcmAfloat32 } from "./sherpa.ts";

/** Lo mínimo que el cliente necesita de un motor para trabajar o degradar. */
export interface MotorLocalBase {
  cargar(): void | Promise<void>;
  transcribir(pcm: Buffer): string | Promise<string>;
  liberar(): void | Promise<void>;
}

export interface OpcionesMotorWorker {
  idioma?: string;
  /** Inyectable para tests: por defecto crea el worker real con `local-worker.ts`. */
  crearWorker?: () => Worker;
  /** Respaldo en proceso si el worker falla; por defecto un `MotorLocal` normal. */
  crearRespaldo?: () => MotorLocalBase;
  /** Tope de espera de una respuesta del worker (carga o decodificación). */
  tiempoEsperaMs?: number;
}

interface Pendiente {
  resolver: (mensaje: MensajeDelWorker) => void;
  rechazar: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const ESPERA_POR_DEFECTO_MS = 180_000;

export class MotorLocalWorker {
  private readonly modelo: ModeloLocal;
  private readonly directorio: string;
  private readonly idioma: string;
  private readonly opciones: OpcionesMotorWorker;

  private worker: Worker | null = null;
  private pendientes = new Map<number, Pendiente>();
  private siguienteId = 1;

  private cargadoFlag = false;
  private cargando: Promise<void> | null = null;
  private workerFallido = false;
  private respaldo: MotorLocalBase | null = null;
  private usandoRespaldoFlag = false;
  private terminado = false;
  private ultimoError: unknown = null;

  constructor(modelo: ModeloLocal, directorio: string, opciones: OpcionesMotorWorker = {}) {
    this.modelo = modelo;
    this.directorio = directorio;
    this.idioma = opciones.idioma && opciones.idioma !== "auto" ? opciones.idioma : "es";
    this.opciones = opciones;
  }

  get cargado(): boolean {
    return this.cargadoFlag;
  }

  /** True si el worker falló y el motor está corriendo en el hilo principal. */
  get usandoRespaldo(): boolean {
    return this.usandoRespaldoFlag;
  }

  get errorDelWorker(): unknown {
    return this.ultimoError;
  }

  async cargar(): Promise<void> {
    if (this.cargadoFlag) return;
    if (this.cargando) return this.cargando;

    const trabajo = (async () => {
      if (this.workerFallido || this.usandoRespaldoFlag) {
        const respaldo = this.obtenerRespaldo();
        await respaldo.cargar();
        this.cargadoFlag = true;
        return;
      }
      try {
        await this.pedir({
          tipo: "cargar",
          id: 0, // lo pone `pedir`
          modelo: this.modelo,
          directorio: this.directorio,
          idioma: this.idioma,
        });
        this.cargadoFlag = true;
      } catch (e) {
        // Se guarda el motivo y se degrada: el camino actual (en proceso) es el que
        // conoce el binding, así que puede andar igual o fallar con un error claro.
        this.ultimoError = e;
        this.workerFallido = true;
        this.cerrarWorker();
        const respaldo = this.obtenerRespaldo();
        this.usandoRespaldoFlag = true;
        await respaldo.cargar();
        this.cargadoFlag = true;
      }
    })().finally(() => {
      this.cargando = null;
    });

    this.cargando = trabajo;
    return trabajo;
  }

  /**
   * Transcribe PCM int16. Va por el worker si está sano; si el worker se cae en plena
   * decodificación, rehace esa misma transcripción en el hilo principal. El usuario no
   * pierde el dictado por una optimización.
   */
  async transcribir(pcm: Buffer): Promise<string> {
    if (!this.cargadoFlag) await this.cargar();
    if (this.usandoRespaldoFlag || this.workerFallido) {
      return await this.obtenerRespaldo().transcribir(pcm);
    }
    try {
      return await this.transcribirMuestras(pcmAfloat32(pcm));
    } catch (e) {
      this.ultimoError = e;
      this.workerFallido = true;
      this.cargadoFlag = false;
      this.cerrarWorker();
      const respaldo = this.obtenerRespaldo();
      this.usandoRespaldoFlag = true;
      await respaldo.cargar();
      this.cargadoFlag = true;
      return await respaldo.transcribir(pcm);
    }
  }

  /**
   * Decodifica muestras float32 ya convertidas (lo usan los parciales en vivo). Si el
   * worker no está disponible tira error: el que llama decide (los parciales se apagan
   * solos; el final usa `transcribir`, que sí degrada).
   */
  async transcribirMuestras(muestras: Float32Array): Promise<string> {
    if (!this.cargadoFlag) await this.cargar();
    if (this.usandoRespaldoFlag || this.workerFallido) {
      throw new Error("el worker local no está activo");
    }
    // El buffer se transfiere (no se copia): si la vista no cubre todo su buffer, se
    // copia a una propia para no mandar muestras de más ni romper la vista.
    const paraTransferir =
      muestras.byteOffset === 0 && muestras.byteLength === muestras.buffer.byteLength
        ? muestras
        : muestras.slice();
    const mensaje: MensajeAlWorker = {
      tipo: "decodificar",
      id: 0, // lo pone `pedir`
      muestras: paraTransferir,
    };
    const respuesta = await this.pedir(mensaje, [paraTransferir.buffer as ArrayBuffer]);
    if (respuesta.tipo !== "texto") throw new Error("respuesta inesperada del worker");
    return respuesta.texto;
  }

  async liberar(): Promise<void> {
    if (this.cargando) {
      try {
        await this.cargando;
      } catch {
        /* si la carga falló, igual se intenta soltar lo que haya */
      }
    }
    if (this.usandoRespaldoFlag || this.workerFallido) {
      await this.obtenerRespaldo().liberar();
      this.cargadoFlag = false;
      return;
    }
    if (this.worker && this.cargadoFlag) {
      try {
        await this.pedir({ tipo: "liberar", id: 0 });
      } catch (e) {
        this.ultimoError = e;
        this.workerFallido = true;
        this.cerrarWorker();
      }
    }
    this.cargadoFlag = false;
  }

  /** Corte definitivo (cierre de sesión): mata el hilo y libera el respaldo. */
  terminar(): void {
    this.terminado = true;
    this.cargadoFlag = false;
    this.cerrarWorker(new Error("el worker local se cerró"));
    try {
      const resultado = this.respaldo?.liberar();
      if (resultado instanceof Promise) void resultado.catch(() => {});
    } catch {
      /* al cerrar no hay a quién avisar */
    }
    this.respaldo = null;
  }

  private obtenerRespaldo(): MotorLocalBase {
    if (!this.respaldo) {
      this.respaldo = this.opciones.crearRespaldo
        ? this.opciones.crearRespaldo()
        : new MotorLocal(this.modelo, this.directorio, { idioma: this.idioma });
    }
    return this.respaldo;
  }

  private crearWorker(): Worker {
    if (this.opciones.crearWorker) return this.opciones.crearWorker();
    return new Worker(new URL("./local-worker.ts", import.meta.url));
  }

  private asegurarWorker(): Worker {
    if (this.worker) return this.worker;
    if (this.terminado) throw new Error("el worker local ya se terminó");
    const w = this.crearWorker();
    w.on("message", (mensaje: MensajeDelWorker) => {
      if (!mensaje || typeof mensaje !== "object") return;
      const pendiente = this.pendientes.get(mensaje.id);
      if (!pendiente) return;
      this.pendientes.delete(mensaje.id);
      if (pendiente.timer) clearTimeout(pendiente.timer);
      if (mensaje.tipo === "error") pendiente.rechazar(new Error(mensaje.mensaje));
      else pendiente.resolver(mensaje);
    });
    const fallo = (e: unknown) => {
      if (this.worker !== w) return;
      const error = e instanceof Error ? e : new Error(`el worker local falló: ${String(e)}`);
      this.ultimoError = error;
      this.workerFallido = true;
      this.cargadoFlag = false;
      this.cerrarWorker(error);
    };
    w.on("error", fallo);
    w.on("exit", (codigo) => {
      // Una salida normal después de terminar() no es una falla que reportar.
      if (this.worker === w && !this.terminado) fallo(new Error(`el worker local salió con código ${codigo}`));
    });
    this.worker = w;
    return w;
  }

  private pedir(mensaje: MensajeAlWorker, transferencias: ArrayBuffer[] = []): Promise<MensajeDelWorker> {
    const w = this.asegurarWorker();
    const id = this.siguienteId++;
    const conId = { ...mensaje, id } as MensajeAlWorker;
    const espera = this.opciones.tiempoEsperaMs ?? ESPERA_POR_DEFECTO_MS;
    return new Promise<MensajeDelWorker>((resolver, rechazar) => {
      const timer = setTimeout(() => {
        this.pendientes.delete(id);
        const error = new Error(`el worker local no respondió en ${espera} ms`);
        this.ultimoError = error;
        this.workerFallido = true;
        this.cargadoFlag = false;
        this.cerrarWorker(error);
        rechazar(error);
      }, espera);
      timer.unref?.();
      this.pendientes.set(id, { resolver, rechazar, timer });
      try {
        w.postMessage(conId, transferencias);
      } catch (e) {
        this.pendientes.delete(id);
        clearTimeout(timer);
        rechazar(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  private cerrarWorker(error?: Error): void {
    const w = this.worker;
    this.worker = null;
    const pendientes = [...this.pendientes.values()];
    this.pendientes.clear();
    for (const p of pendientes) {
      if (p.timer) clearTimeout(p.timer);
      p.rechazar(error ?? new Error("el worker local se cerró"));
    }
    if (w) {
      try {
        void w.terminate().catch(() => {});
      } catch {
        /* ya estaba muerto */
      }
    }
  }
}
