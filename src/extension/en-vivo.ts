/**
 * en-vivo.ts — re-decodificar el audio que crece y emitir parciales estabilizados.
 *
 * Por qué existe: hoy el texto aparece sólo al cortar. Para ver texto mientras hablás,
 * cada ~500 ms se decodifica una ventana del audio acumulado y se pasa por
 * `EstabilizadorParcial` (LocalAgreement-2). Los motores remotos no entran acá: mandar
 * 500 ms a un endpoint pago por cada parcial sería carísimo y lento.
 *
 * La ventana: decodificar un dictado de 60 s entero cada 500 ms sería cada vez más caro.
 * Pasado `ventanaMuestras` (6 s por defecto), se busca el punto más silencioso cerca del
 * final, se decodifica UNA vez el tramo viejo y se fija su texto; los parciales siguen
 * sólo con el audio nuevo. El final del dictado se decodifica entero aparte, así que
 * nada de esto cambia el texto que se pega.
 *
 * Si una decodificación falla, la sesión se apaga (`alFallar`): el dictado sigue y el
 * final reporta el error real. Los parciales nunca pueden romper el dictado.
 */

import { EstabilizadorParcial, quitarEtiquetasNoVoz, quitarPuntuacionFinal } from "./parciales.ts";
import { muestrasDePcm } from "./sherpa.ts";

export interface OpcionesEnVivo {
  /** Decodifica muestras float32 a 16 kHz y devuelve el texto crudo del parcial. */
  decodificar: (muestras: Float32Array) => Promise<string>;
  /** Texto a mostrar (estable + cola inestable). */
  alParcial: (texto: string) => void;
  /** Cada cuánto se intenta un parcial. */
  intervaloMs?: number;
  /** Máximo de audio que se decodifica por parcial (6 s a 16 kHz, como Marmalade). */
  ventanaMuestras?: number;
  /** Audio mínimo para intentar el primer parcial (evita decodificar 100 ms de nada). */
  minimoMuestras?: number;
  /** Rango, medido desde el final, donde se busca el punto quieto para cortar la ventana. */
  corteDesdeFinMuestras?: number;
  corteHastaFinMuestras?: number;
  /** Se llama una vez si un parcial falla; la sesión queda apagada. */
  alFallar?: (error: unknown) => void;
}

const INTERVALO_DEFECTO_MS = 500;
const VENTANA_DEFECTO_MUESTRAS = 96_000; // 6 s a 16 kHz (igual que StreamingSession.kt)
const MINIMO_DEFECTO_MUESTRAS = 4_800; // 300 ms
const CORTE_DESDE_FIN_DEFECTO = 40_000; // 2,5 s
const CORTE_HASTA_FIN_DEFECTO = 8_000; // 0,5 s

export class SesionEnVivo {
  private readonly opciones: OpcionesEnVivo;
  private readonly intervaloMs: number;
  private readonly ventanaMuestras: number;
  private readonly minimoMuestras: number;
  private readonly corteDesdeFin: number;
  private readonly corteHastaFin: number;

  private trozos: Buffer[] = [];
  private muestrasTotales = 0;
  private desdeMuestras = 0;
  private ultimaMuestraDecodificada = 0;
  private fijado = "";
  private readonly estabilizador = new EstabilizadorParcial();

  private timer: ReturnType<typeof setInterval> | null = null;
  private enVuelo = false;
  private cerrada = false;
  private fallo = false;
  private version = 0;

  constructor(opciones: OpcionesEnVivo) {
    this.opciones = opciones;
    this.intervaloMs = Math.max(50, opciones.intervaloMs ?? INTERVALO_DEFECTO_MS);
    this.ventanaMuestras = Math.max(1_600, opciones.ventanaMuestras ?? VENTANA_DEFECTO_MUESTRAS);
    this.minimoMuestras = Math.max(1_600, opciones.minimoMuestras ?? MINIMO_DEFECTO_MUESTRAS);
    this.corteDesdeFin = Math.max(0, opciones.corteDesdeFinMuestras ?? CORTE_DESDE_FIN_DEFECTO);
    this.corteHastaFin = Math.max(0, opciones.corteHastaFinMuestras ?? CORTE_HASTA_FIN_DEFECTO);
  }

  get activa(): boolean {
    return !this.cerrada && !this.fallo;
  }

  /** Arranca el reloj de parciales. Se puede no llamar y usar `paso()` a mano (tests). */
  iniciar(): void {
    if (this.timer || this.cerrada) return;
    this.timer = setInterval(() => {
      void this.paso();
    }, this.intervaloMs);
    this.timer.unref?.();
  }

  /** Suma un chunk de PCM int16 (se copia: el micrófono puede reusar el buffer). */
  agregar(pcm: Buffer): void {
    if (this.cerrada || this.fallo || !pcm.length) return;
    this.trozos.push(Buffer.from(pcm));
    this.muestrasTotales += pcm.length >> 1;
  }

  /** Corta los parciales (fin de grabación, cancelación o error del micrófono). */
  detener(): void {
    this.cerrada = true;
    this.version++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Un ciclo de parcial. Devuelve cuando terminó (o si no había nada nuevo que hacer). */
  async paso(): Promise<void> {
    if (this.cerrada || this.fallo || this.enVuelo) return;
    if (this.muestrasTotales - this.desdeMuestras < this.minimoMuestras) return;
    if (this.muestrasTotales === this.ultimaMuestraDecodificada) return;

    this.enVuelo = true;
    const version = this.version;
    const vigente = () => !this.cerrada && !this.fallo && version === this.version && !this.fallo;
    try {
      // Dictado largo: el tramo viejo se fija una vez en un punto quieto y los parciales
      // siguen con el audio nuevo, para no re-decodificar 60 s cada 500 ms.
      if (this.muestrasTotales - this.desdeMuestras > this.ventanaMuestras) {
        const corte = this.elegirCorte();
        const prefijo = this.extraer(this.desdeMuestras, corte);
        const textoPrefijo = await this.opciones.decodificar(prefijo);
        if (!vigente()) return;
        const limpio = quitarPuntuacionFinal(quitarEtiquetasNoVoz(textoPrefijo));
        if (limpio) this.fijado = [this.fijado, limpio].filter(Boolean).join(" ");
        this.desdeMuestras = corte;
        this.estabilizador.reiniciar();
      }

      const hasta = this.muestrasTotales;
      if (hasta - this.desdeMuestras < this.minimoMuestras) return;
      const ventana = this.extraer(this.desdeMuestras, hasta);
      const texto = await this.opciones.decodificar(ventana);
      if (!vigente()) return;

      const limpio = quitarPuntuacionFinal(quitarEtiquetasNoVoz(texto));
      const hipotesis = [this.fijado, limpio].filter(Boolean).join(" ");
      if (!hipotesis) {
        this.ultimaMuestraDecodificada = this.muestrasTotales;
        return;
      }
      const mostrado = this.estabilizador.actualizar(hipotesis);
      if (mostrado && vigente()) this.opciones.alParcial(mostrado);
      this.ultimaMuestraDecodificada = this.muestrasTotales;
    } catch (e) {
      this.fallo = true;
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      this.opciones.alFallar?.(e);
    } finally {
      this.enVuelo = false;
    }
  }

  /** Busca el punto más silencioso en [fin - corteDesde, fin - corteHasta] y corta ahí. */
  private elegirCorte(): number {
    const fin = this.muestrasTotales;
    const desde = this.desdeMuestras;
    let inicioRango = Math.max(desde + 1, fin - this.corteDesdeFin);
    let finRango = Math.min(fin - 1, fin - this.corteHastaFin);
    if (finRango < inicioRango) {
      // Rango degenerado (audio apenas mayor que la ventana): se corta cerca del final.
      return Math.max(desde + 1, Math.min(fin - 1, fin - Math.floor(this.ventanaMuestras / 2)));
    }
    const bloque = 160; // 10 ms: suficiente para encontrar un hueco entre palabras
    let mejorInicio = inicioRango;
    let mejorEnergia = Number.POSITIVE_INFINITY;
    for (let m = inicioRango; m + bloque <= finRango; m += bloque) {
      const energia = this.energia(m, m + bloque);
      if (energia < mejorEnergia) {
        mejorEnergia = energia;
        mejorInicio = m;
      }
    }
    // Se prefiere cortar al comienzo del bloque quieto; si no hubo bloques, el inicio.
    if (mejorEnergia === Number.POSITIVE_INFINITY) mejorInicio = inicioRango;
    return Math.max(desde + 1, Math.min(fin - 1, mejorInicio));
  }

  private energia(desdeMuestra: number, hastaMuestra: number): number {
    let suma = 0;
    let cuenta = 0;
    let pos = 0;
    for (const trozo of this.trozos) {
      const inicioTrozo = pos;
      const finTrozo = pos + (trozo.length >> 1);
      pos = finTrozo;
      if (finTrozo <= desdeMuestra) continue;
      if (inicioTrozo >= hastaMuestra) break;
      const a = Math.max(desdeMuestra, inicioTrozo);
      const b = Math.min(hastaMuestra, finTrozo);
      for (let m = a; m < b; m++) {
        const v = trozo.readInt16LE((m - inicioTrozo) * 2) / 32768;
        suma += v * v;
        cuenta++;
      }
    }
    return cuenta ? suma / cuenta : Number.POSITIVE_INFINITY;
  }

  /** Copia el tramo de audio [desde, hasta) en un Float32Array para el decodificador. */
  private extraer(desdeMuestra: number, hastaMuestra: number): Float32Array {
    const desde = Math.max(0, Math.min(this.muestrasTotales, Math.floor(desdeMuestra)));
    const hasta = Math.max(desde, Math.min(this.muestrasTotales, Math.floor(hastaMuestra)));
    const salida = new Float32Array(hasta - desde);
    let pos = 0;
    let escrito = 0;
    for (const trozo of this.trozos) {
      const cantidad = trozo.length >> 1;
      const inicioTrozo = pos;
      const finTrozo = pos + cantidad;
      pos = finTrozo;
      if (finTrozo <= desde) continue;
      if (inicioTrozo >= hasta) break;
      const a = Math.max(desde, inicioTrozo);
      const b = Math.min(hasta, finTrozo);
      const parcial = muestrasDePcm(trozo, a - inicioTrozo, b - inicioTrozo);
      salida.set(parcial, escrito);
      escrito += parcial.length;
    }
    // `salida` puede quedar más corta si los trozos no cubren todo (no debería): se
    // devuelve la vista escrita para no mandar ceros de relleno al modelo.
    return escrito === salida.length ? salida : salida.subarray(0, escrito);
  }
}
