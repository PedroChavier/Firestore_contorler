// firestoreSerde.js — serializacao/desserializacao fiel entre Firestore e JSON.
//
// Resolve dois problemas do export/import:
//
//  1. Separacao explicita de subcolecoes x campos. No export, as subcolecoes de
//     um documento ficam aninhadas sob a chave reservada SUBCOLLECTIONS_KEY, em
//     vez de misturadas com os campos. Assim o import nao precisa "adivinhar"
//     (heuristica) o que e campo e o que e subcolecao — um campo do tipo
//     "mapa de mapas" deixa de ser confundido com subcolecao.
//
//  2. Tipos especiais do Firestore. doc.data() devolve Timestamp, GeoPoint,
//     DocumentReference e Bytes (Buffer). Sem tratamento, JSON.stringify os
//     transforma em mapas comuns e o import os grava quebrados. Aqui eles viram
//     uma forma marcada ({ __type__: ... }) e sao reconstruidos no import.
//
// As chaves __type__ e __collections__ batem no padrao reservado __.*__ que o
// Firestore proibe em nomes de campo, entao nunca colidem com dados reais.

const SUBCOLLECTIONS_KEY = "__collections__";
const TYPE_KEY = "__type__";

// Firestore -> JSON. `admin` e usado para reconhecer as classes especiais.
function serialize(admin, value) {
  const FS = admin.firestore;

  if (value === null || value === undefined) return null;

  if (value instanceof FS.Timestamp) {
    return { [TYPE_KEY]: "timestamp", seconds: value.seconds, nanoseconds: value.nanoseconds };
  }
  if (value instanceof FS.GeoPoint) {
    return { [TYPE_KEY]: "geopoint", latitude: value.latitude, longitude: value.longitude };
  }
  if (value instanceof FS.DocumentReference) {
    return { [TYPE_KEY]: "reference", path: value.path };
  }
  if (Buffer.isBuffer(value)) {
    return { [TYPE_KEY]: "bytes", base64: value.toString("base64") };
  }

  if (typeof value === "number") {
    // JSON nao representa NaN/Infinity (viram null). Preservamos via marcador.
    if (Number.isNaN(value)) return { [TYPE_KEY]: "double", value: "NaN" };
    if (value === Infinity) return { [TYPE_KEY]: "double", value: "Infinity" };
    if (value === -Infinity) return { [TYPE_KEY]: "double", value: "-Infinity" };
    return value;
  }

  if (Array.isArray(value)) return value.map((v) => serialize(admin, v));

  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = serialize(admin, v);
    return out;
  }

  return value; // string, boolean
}

// JSON -> Firestore. `db` e necessario para reconstruir DocumentReference no
// banco-alvo correto (inclusive named databases).
function revive(admin, db, value) {
  const FS = admin.firestore;

  if (Array.isArray(value)) return value.map((v) => revive(admin, db, v));

  if (value && typeof value === "object") {
    const type = value[TYPE_KEY];
    if (type === "timestamp") return new FS.Timestamp(value.seconds, value.nanoseconds);
    if (type === "geopoint") return new FS.GeoPoint(value.latitude, value.longitude);
    if (type === "reference") return db.doc(value.path);
    if (type === "bytes") return Buffer.from(value.base64, "base64");
    if (type === "double") {
      if (value.value === "NaN") return NaN;
      if (value.value === "Infinity") return Infinity;
      return -Infinity;
    }

    // Compatibilidade: Timestamp no formato antigo {_seconds, _nanoseconds}.
    const keys = Object.keys(value);
    if (
      keys.length === 2 &&
      keys.includes("_seconds") &&
      keys.includes("_nanoseconds") &&
      typeof value._seconds === "number" &&
      typeof value._nanoseconds === "number"
    ) {
      return new FS.Timestamp(value._seconds, value._nanoseconds);
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = revive(admin, db, v);
    return out;
  }

  return value;
}

module.exports = { serialize, revive, SUBCOLLECTIONS_KEY };
