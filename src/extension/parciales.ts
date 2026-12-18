/**
 * parciales.ts — LocalAgreement-2: convertir parciales que titilan en texto estable.
 *
 * Por qué existe: el motor re-decodifica el audio que crece cada ~500 ms. Una decodificación
 * que termina a mitad de palabra cambia las últimas palabras, o hace que Whisper repita
 * ("test test test"). Mostrado crudo, el texto parpadea; el usuario no sabe qué va a quedar.
 *
 * La idea (la misma de `whisper_streaming` y de `PartialStabilizer.kt` de Marmalade):
 *  - las palabras en las que DOS parciales seguidos coinciden, después de lo ya estable,
 *    pasan a estables;
 *  - lo estable NUNCA se retira: por eso no titila;
 *  - lo que sigue (la cola inestable) se reescribe con el último parcial;
 *  - la última palabra del parcial nunca se estabiliza: su audio suele estar cortado;
 *  - antes de comparar se limpia el parcial: etiquetas de no-voz ("[hablando en idioma
 *    extranjero]", "(música)") y repeticiones al final ("test test test");
 *  - las palabras se comparan sin mayúsculas ni puntuación;
 *  - si el modelo cambia de opinión sobre lo estable, la cola nueva se alinea con lo
 *    estable por la menor cantidad de ediciones (`alinearFinal`), así una palabra
 *    reescrita no se muestra dos veces.
 *
 * El texto final del dictado NO sale de acá: el final se decodifica entero y reemplaza
 * todo. Esto es sólo lo que se ve mientras hablás.
 */

const REPETICIONES_COLA = 3;
const PERIODO_MAXIMO = 3;
const PALABRAS_DIGITO = new Set([
  "zero", "oh", "o", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve",
]);

// Etiquetas de no-voz: corchetes completos (`[BLANK_AUDIO]`, `[hablando en idioma extranjero]`),
// notas musicales, y grupos entre paréntesis o asteriscos que nombran un ruido.
const ETIQUETA_CORCHETE = /\[[^\]]{1,60}\]|[♪♫]+/gu;
const ETIQUETA_PAREN = /\(([^()]{1,40})\)/gu;
const ETIQUETA_ASTERISCO = /\*\s*([^*]{1,40}?)\s*\*/gu;
const CORCHETES_SUELTOS = /(^|\s)[([]+(?=\s|$)/gu;

const PALABRAS_RUIDO = new Set([
  // español
  "risas", "risa", "riendo", "aplausos", "aplauso", "música", "musica", "tos", "tosiendo", "silencio",
  "ruido", "ruidos", "suspiro", "suspiros", "suspirando", "hablando", "idioma", "extranjero",
  "extranjera", "lengua", "ininteligible", "inaudible", "fondo", "ambiente", "sonido", "sonidos",
  // inglés (Whisper suele contestar en inglés)
  "applause", "applauding", "clapping", "laugh", "laughs", "laughing", "laughter", "cough", "coughs",
  "coughing", "sigh", "sighs", "breathing", "music", "singing", "humming", "noise", "noises", "silence",
  "inaudible", "indistinct", "unintelligible", "mumbling", "crosstalk", "chatter", "static", "beep",
  "beeps", "click", "clicks", "typing", "knocking", "footsteps", "distant", "background", "speaking",
  "talking", "foreign", "language", "blank_audio", "audio",
  // otras que aparecen en los tags de Whisper
  "musik", "klopfen", "applaus", "gelach", "cris",
]);

const CONTEXTO_RUIDO = new Set([
  "a", "an", "the", "and", "of", "in", "on", "with", "background", "distant", "soft", "softly", "loud",
  "loudly", "faint", "playing", "sound", "sounds", "effect", "effects",
  "en", "el", "la", "de", "del", "un", "una", "con", "fondo", "suave", "lejano", "sonido", "sonidos",
]);

function esEtiquetaRuido(interior: string, permitirMayusculas = true): boolean {
  const letras = Array.from(interior).filter((c) => /\p{L}/u.test(c));
  if (permitirMayusculas && letras.length >= 2 && letras.every((c) => c === c.toUpperCase())) return true;
  const palabras = interior.toLowerCase().split(/\s+/).filter(Boolean);
  if (!palabras.length || palabras.length > 4) return false;
  const hayRuido = palabras.some((p) => PALABRAS_RUIDO.has(p));
  const todasConocidas = palabras.every((p) => PALABRAS_RUIDO.has(p) || CONTEXTO_RUIDO.has(p));
  return hayRuido && todasConocidas;
}

/** Saca etiquetas de no-voz de un parcial, como `Phantoms.stripNonSpeech`. */
export function quitarEtiquetasNoVoz(texto: string): string {
  let t = texto.replace(ETIQUETA_CORCHETE, " ");
  t = t.replace(ETIQUETA_PAREN, (completo, interior: string) =>
    esEtiquetaRuido(interior, true) ? " " : completo,
  );
  t = t.replace(ETIQUETA_ASTERISCO, (completo, interior: string) =>
    esEtiquetaRuido(interior, false) ? " " : completo,
  );
  t = t.replace(CORCHETES_SUELTOS, " ");
  return t.replace(/\s+/g, " ").trim();
}

/** Clave de comparación: sólo letras y números, en minúsculas. */
export function clavePalabra(palabra: string): string {
  return Array.from(palabra)
    .filter((c) => /[\p{L}\p{N}]/u.test(c))
    .join("")
    .toLowerCase();
}

/**
 * Corta una repetición al final del texto ("a test test test" → "a test"). Es la misma
 * idea que `Phantoms.cutTailRepeats`: una repetición de 3 o más copias al final es un
 * bucle del decodificador, no habla; los números no se tocan (un teléfono repite dígitos).
 */
export function cortarRepeticionesCola(texto: string): string {
  let palabras = texto.split(/\s+/).filter(Boolean);
  let cortoAlgo = false;
  while (true) {
    const claves = palabras.map(clavePalabra);
    const fin = claves.findLastIndex((c) => c.length > 0) + 1;
    const corte = repeticionEnCola(claves.slice(0, fin));
    if (corte === null) break;
    palabras = palabras.slice(0, corte);
    cortoAlgo = true;
  }
  if (cortoAlgo && palabras.length) {
    const ultima = palabras[palabras.length - 1]!.replace(/[,;:]+$/, "");
    palabras = [...palabras.slice(0, -1), ultima];
  }
  const salida = palabras.join(" ");
  return salida === texto ? texto : salida;
}

/** Dónde cortar si el final de `claves` es una repetición, o null si no lo es. */
function repeticionEnCola(claves: readonly string[]): number | null {
  let mejor: number | null = null;
  for (let p = 1; p <= PERIODO_MAXIMO; p++) {
    for (let resto = 0; resto <= p; resto++) {
      const fin = claves.length - resto;
      if (fin < p * REPETICIONES_COLA) continue;
      const bloque = claves.slice(fin - p, fin);
      if (bloque.some((c) => !c || PALABRAS_DIGITO.has(c) || /^\d+$/.test(c))) continue;
      const inacabada = Array.from({ length: resto }, (_, k) => k).every((k) => {
        const clave = claves[fin + k]!;
        if (!clave) return false;
        return k === resto - 1 ? bloque[k]!.startsWith(clave) : bloque[k] === clave;
      });
      if (!inacabada) continue;
      let inicio = fin - p;
      while (inicio - p >= 0 && bloque.every((b, i) => claves[inicio - p + i] === b)) inicio -= p;
      if ((fin - inicio) / p < REPETICIONES_COLA) continue;
      const corte = bloque.every((c) => c.length === 1 && c !== "a" && c !== "i") ? inicio : inicio + p;
      if (mejor === null || corte < mejor) mejor = corte;
    }
  }
  return mejor;
}

/**
 * Dónde termina lo estable dentro de las palabras de un parcial nuevo: el `j` para el que
 * `palabras[0, j)` está a la menor cantidad de ediciones (insertar, borrar, sustituir) de
 * `estables`. Si empatan, gana el que hace que el resto empiece con más palabras de
 * `ultimaCola`, y si sigue el empate, el `j` más grande. Así una palabra reescrita por el
 * modelo no se muestra dos veces y una que desapareció no se lleva la siguiente.
 */
export function alinearFinal(
  estables: readonly string[],
  palabras: readonly string[],
  ultimaCola: readonly string[] = [],
): number {
  if (!estables.length) return 0;
  let previa = Array.from({ length: palabras.length + 1 }, (_, j) => j);
  for (let i = 1; i <= estables.length; i++) {
    const fila = new Array<number>(palabras.length + 1);
    fila[0] = i;
    for (let j = 1; j <= palabras.length; j++) {
      const sustituir = previa[j - 1]! + (estables[i - 1] === palabras[j - 1] ? 0 : 1);
      fila[j] = Math.min(sustituir, previa[j]! + 1, fila[j - 1]! + 1);
    }
    previa = fila;
  }
  const minimo = Math.min(...previa);
  let mejor = 0;
  let mejorCoincide = -1;
  for (let j = 0; j <= palabras.length; j++) {
    if (previa[j] !== minimo) continue;
    let coincide = 0;
    while (
      coincide < ultimaCola.length &&
      j + coincide < palabras.length &&
      ultimaCola[coincide] === palabras[j + coincide]
    ) {
      coincide++;
    }
    if (coincide > mejorCoincide || (coincide === mejorCoincide && j > mejor)) {
      mejor = j;
      mejorCoincide = coincide;
    }
  }
  return mejor;
}

/** Quita puntuación de cierre para mostrar un parcial más limpio. */
export function quitarPuntuacionFinal(texto: string): string {
  return texto.replace(/[\s.,;:!?…]+$/u, "");
}

/**
 * El estabilizador de un dictado: un solo uso por grabación, no es thread-safe.
 * `actualizar` recibe el último parcial y devuelve lo que se muestra: estable + cola.
 */
export class EstabilizadorParcial {
  private estables: string[] = [];
  private ultimaCola: string[] = [];

  /** Cuántas palabras del comienzo de lo mostrado ya son estables. */
  get palabrasEstables(): number {
    return this.estables.length;
  }

  /** Olvida todo: el próximo parcial empieza de cero (se usa al fijar un prefijo). */
  reiniciar(): void {
    this.estables = [];
    this.ultimaCola = [];
  }

  actualizar(texto: string): string {
    const palabras = cortarRepeticionesCola(quitarEtiquetasNoVoz(texto))
      .split(" ")
      .filter(Boolean);
    const clavesPalabras = palabras.map(clavePalabra);
    const desde = alinearFinal(
      this.estables.map(clavePalabra),
      clavesPalabras,
      this.ultimaCola.map(clavePalabra),
    );
    const cola = palabras.slice(desde);
    // Palabras acordadas con el parcial anterior, nunca la última de este parcial.
    let acordadas = 0;
    while (
      acordadas < Math.min(cola.length - 1, this.ultimaCola.length) &&
      clavePalabra(cola[acordadas]!) === clavePalabra(this.ultimaCola[acordadas]!)
    ) {
      acordadas++;
    }
    if (acordadas > 0) this.estables.push(...cola.slice(0, acordadas));
    this.ultimaCola = cola.slice(acordadas);
    return [...this.estables, ...this.ultimaCola].join(" ");
  }
}
