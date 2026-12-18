/**
 * lineas.ts — partir texto en líneas de ancho fijo para el overlay.
 *
 * El overlay dibuja el parcial en vivo abajo de la onda, con un máximo de líneas para
 * que la ventana no crezca sin control: se muestran las últimas, que son las que se
 * están reescribiendo.
 */

/** Envuelve `texto` en líneas de hasta `ancho` columnas visuales y devuelve las últimas `maxLineas`. */
export function envolverTexto(texto: string, ancho: number, maxLineas: number): string[] {
  const limite = Math.max(8, Math.floor(ancho));
  const palabras = texto.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  if (!palabras.length || maxLineas <= 0) return [];

  const lineas: string[] = [];
  let actual = "";
  const agregar = (palabra: string) => {
    // Una palabra más larga que la línea se corta en trozos: mejor eso que desbordar.
    if (palabra.length > limite) {
      if (actual) {
        lineas.push(actual);
        actual = "";
      }
      let resto = palabra;
      while (resto.length > limite) {
        lineas.push(resto.slice(0, limite));
        resto = resto.slice(limite);
      }
      actual = resto;
      return;
    }
    if (!actual) {
      actual = palabra;
      return;
    }
    if (actual.length + 1 + palabra.length <= limite) {
      actual += " " + palabra;
    } else {
      lineas.push(actual);
      actual = palabra;
    }
  };
  for (const palabra of palabras) agregar(palabra);
  if (actual) lineas.push(actual);
  return lineas.slice(-maxLineas);
}
