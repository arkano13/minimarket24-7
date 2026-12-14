// Lectura/escritura de un JSON pequeño en el volumen (/data), para datos que
// deben sobrevivir a reinicios del bot pero no a una sesión desvinculada.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export async function leerJson(archivo, porDefecto = null) {
  try {
    return JSON.parse(await readFile(archivo, "utf8"));
  } catch {
    return porDefecto;
  }
}

export async function guardarJson(archivo, valor) {
  await mkdir(path.dirname(archivo), { recursive: true });
  const temporal = `${archivo}.tmp`;
  await writeFile(temporal, JSON.stringify(valor));
  await rename(temporal, archivo);
}
