const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { preflight } = require("./doctor");
const { serialize, revive, SUBCOLLECTIONS_KEY } = require("./firestoreSerde");
const { installTerminalGuard } = require("./terminal");

// admin/db/projeto so sao definidos depois que o preflight confirma o ambiente.
let admin;
let db;
let projectId;
let databaseId;

// Título do cabeçalho (muda conforme a ação escolhida no menu inicial).
let screenTitle = "Firestore Control";
// Modo de importação atual (null fora do fluxo de import).
let mode = null;

installTerminalGuard();

const EXPORT_DIR = "export"; // único diretório de origem da importação
const BACKUPS_DIR = path.join(__dirname, "backups");

// Decodifica o ESC isolado rápido. Sem isso o Node segura o ESC por 500ms esperando
// virar sequência de seta; mashar ESC + navegar deixa o decodificador preso e a
// entrada trava. Inicializado uma vez aqui.
readline.emitKeypressEvents(process.stdin, { escapeCodeTimeout: 50 });

// ─── Modos de importação ──────────────────────────────────────────────────────

// Rótulos das seções por escopo (usados nos cabeçalhos do menu e da tabela "h").
const SCOPE_LABELS = {
  field: "Nível de campo · não apaga documentos",
  doc: "Nível de documento / coleção · apaga docs e coleções",
  db: "Nível de banco inteiro · apaga e reimporta tudo",
};

// Ordenados por escopo: campo → documento/coleção → banco inteiro.
const MODES = [
  // ── Nível de campo (não-destrutivos) ──
  {
    id: "merge",
    scope: "field",
    label: "Merge",
    hint: "atualiza campos sem apagar o restante",
    color: "\x1b[32m",
    danger: false,
  },
  {
    id: "update",
    scope: "field",
    label: "Atualizar campos",
    hint: "só altera campos que JÁ existem no doc (ignora campos novos do JSON)",
    color: "\x1b[36m",
    danger: false,
  },
  {
    id: "insert",
    scope: "field",
    label: "Inserir campos",
    hint: "só adiciona campos que NÃO existem no doc (não altera os existentes)",
    color: "\x1b[35m",
    danger: false,
  },
  // ── Nível de documento / coleção (destrutivos) ──
  {
    id: "replace",
    scope: "doc",
    label: "Sobrescrever documentos",
    hint: "cada doc listado fica idêntico ao JSON; docs não listados ficam intactos",
    color: "\x1b[33m",
    danger: true,
  },
  {
    id: "mirror",
    scope: "doc",
    label: "Espelhar coleção",
    hint: "deixa a coleção idêntica ao JSON (sobrescreve listados, apaga os que sobraram)",
    color: "\x1b[33m",
    danger: true,
  },
  {
    id: "recreate",
    scope: "doc",
    label: "Recriar coleção",
    hint: "APAGA a coleção inteira e insere do zero",
    color: "\x1b[31m",
    danger: true,
  },
  // ── Nível de banco inteiro (destrutivo) ──
  {
    id: "wipe",
    scope: "db",
    label: "Restaurar banco",
    hint: "APAGA o banco INTEIRO (todas as coleções, mesmo fora do JSON) e reimporta do JSON",
    color: "\x1b[1;91m",
    danger: true,
    wipesDb: true,
  },
  // Para apenas esvaziar o banco (sem reimportar), use a ação Apagar e selecione
  // todas as coleções (tecla A).
];

function modeMeta(id) {
  return MODES.find((m) => m.id === id);
}

// Tipos especiais do Firestore (Timestamp, GeoPoint, DocumentReference, Bytes) e
// a separação campos/subcoleções são tratados em firestoreSerde.js (serialize no
// export, revive na importação).

// ─── Terminal helpers (compartilhados) ────────────────────────────────────────

function moveCursor(n) {
  if (n > 0) process.stdout.write(`\x1b[${n}B`);
  if (n < 0) process.stdout.write(`\x1b[${Math.abs(n)}A`);
}

function clearLine() {
  process.stdout.write("\r\x1b[K");
}

function cls() {
  console.clear();
}

// Enter pode chegar como "return" (\r) ou "enter" (\n) dependendo do
// terminal/SO (no Windows é comum vir \n). Aceitamos os dois.
function isEnter(key) {
  return key.name === "return" || key.name === "enter";
}

function printHeader() {
  console.log(`\n\x1b[1m🔥 ${screenTitle}\x1b[0m`);
  if (projectId) {
    console.log(
      `\x1b[90m⌖ Projeto:\x1b[0m \x1b[1;33m${projectId}\x1b[0m \x1b[90m·  banco ${databaseId}\x1b[0m`
    );
  }
  if (mode) {
    const m = modeMeta(mode);
    console.log(
      `\x1b[90mModo:\x1b[0m ${m.color}${m.label}\x1b[0m \x1b[90m(${m.hint})\x1b[0m`
    );
  }
  console.log("");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Renderizador genérico com redraw incremental (padrão usado em todos os prompts).
function makeRenderer(renderFn) {
  let lastLines = [];
  return () => {
    if (lastLines.length > 0) {
      moveCursor(-(lastLines.length - 1));
      lastLines.forEach(() => {
        clearLine();
        moveCursor(1);
      });
      moveCursor(-lastLines.length);
      clearLine();
    }
    lastLines = renderFn();
    process.stdout.write(lastLines.join("\n"));
  };
}

function cancel() {
  cls();
  console.log("\n\x1b[33m⚠️  Processo cancelado.\x1b[0m\n");
  process.exit(0);
}

async function pressAnyKey(msg) {
  return new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdout.write(`\x1b[90m${msg}\x1b[0m`);
    const handler = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
      process.stdout.write("\n");
      resolve();
    };
    process.stdin.on("keypress", handler);
  });
}

// ─── Nomes de arquivo / backup (compartilhados) ───────────────────────────────

function dateStamp() {
  const pad = (n) => String(n).padStart(2, "0");
  const now = new Date();
  const dd = pad(now.getDate());
  const mm = pad(now.getMonth() + 1);
  const aa = pad(now.getFullYear() % 100);
  const hh = pad(now.getHours());
  const min = pad(now.getMinutes());
  const ss = pad(now.getSeconds());
  return `${dd}-${mm}-${aa} ${hh}-${min}-${ss}`;
}

// Nome padrão sugerido na exportação (sem prefixo nem extensão).
function defaultBackupName() {
  return `backup ${dateStamp()}`;
}

// Nome dos backups automáticos (import/delete): "<prefixo> dd-mm-aa hh-min-ss.json".
function autoBackupName(prefix) {
  return `${prefix} ${dateStamp()}.json`;
}

function sanitizeFilename(name) {
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "-").trim();
  return cleaned || defaultBackupName();
}

// ─── Firestore (compartilhado) ────────────────────────────────────────────────

// Lê uma coleção (recursivamente, com subcoleções) e devolve a forma serializável.
// onProgress é opcional (usado na exportação para a barra de progresso).
async function exportCollection(colRef, onProgress) {
  const snapshot = await colRef.get();
  const result = {};
  let processed = 0;
  const total = snapshot.size;

  for (const doc of snapshot.docs) {
    result[doc.id] = serialize(admin, doc.data());
    processed += 1;
    if (onProgress) onProgress(processed, total, doc.id);

    const subCols = await doc.ref.listCollections();
    if (subCols.length > 0) {
      const subs = {};
      for (const subCol of subCols) {
        subs[subCol.id] = await exportCollection(subCol);
      }
      result[doc.id][SUBCOLLECTIONS_KEY] = subs;
    }
  }

  return result;
}

// ─── Seletor de coleções (export + delete) ────────────────────────────────────

function renderCollectionMenu(collections, selected, cursor, opts) {
  const { title, enterVerb, allSuffix } = opts;
  const lines = [];

  lines.push(`\x1b[36m? \x1b[1m${title}\x1b[0m`);
  lines.push(
    `\x1b[90m  ↑↓ navegar  |  espaço selecionar  |  A todas  |  N nenhuma  |  Enter ${enterVerb}  |  Tab sair\x1b[0m`
  );
  lines.push("");

  lines.push(
    `  ${cursor === -2 ? "\x1b[36m❯\x1b[0m" : " "} ${
      selected.size === collections.length
        ? "\x1b[32m◉\x1b[0m"
        : "\x1b[90m◯\x1b[0m"
    } \x1b[1mSelecionar todas\x1b[0m${allSuffix ? ` \x1b[90m${allSuffix}\x1b[0m` : ""}`
  );

  lines.push(
    `  ${cursor === -1 ? "\x1b[36m❯\x1b[0m" : " "} ${
      selected.size === 0 ? "\x1b[32m◉\x1b[0m" : "\x1b[90m◯\x1b[0m"
    } \x1b[1mSelecionar nenhuma\x1b[0m`
  );

  lines.push("");

  collections.forEach((col, i) => {
    const isSelected = selected.has(col);
    const isCursor = cursor === i;
    const check = isSelected ? "\x1b[32m◉\x1b[0m" : "\x1b[90m◯\x1b[0m";
    const arrow = isCursor ? "\x1b[36m❯\x1b[0m" : " ";
    const label = isCursor ? `\x1b[36m${col}\x1b[0m` : col;
    lines.push(`  ${arrow} ${check} ${label}`);
  });

  return lines;
}

async function selectCollections(collections, opts = {}) {
  const settings = {
    title: opts.title || "Selecione as coleções",
    enterVerb: opts.enterVerb || "confirmar",
    allSuffix: opts.allSuffix || "",
  };
  const initialSelected = opts.initialSelected || new Set();

  return new Promise((resolve) => {
    const selected = new Set(initialSelected);
    let cursor = 0;

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() =>
      renderCollectionMenu(collections, selected, cursor, settings)
    );
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (key.name === "up") {
        cursor = cursor <= -2 ? collections.length - 1 : cursor - 1;
      } else if (key.name === "down") {
        cursor = cursor >= collections.length - 1 ? -2 : cursor + 1;
      } else if (key.name === "space" || (isEnter(key) && cursor < 0)) {
        if (cursor === -2) {
          collections.forEach((c) => selected.add(c));
        } else if (cursor === -1) {
          selected.clear();
        } else {
          const col = collections[cursor];
          if (selected.has(col)) selected.delete(col);
          else selected.add(col);
        }
      } else if (key.name === "a") {
        collections.forEach((c) => selected.add(c));
      } else if (key.name === "n") {
        selected.clear();
      } else if (isEnter(key) && cursor >= 0) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm", selected: [...selected] });
        return;
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      } else if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ─── Escolha de backup (import + delete) ──────────────────────────────────────

function renderBackupChoice(cursor, verb) {
  const opts = [
    {
      label: `Sim — salvar backup em backups/ antes de ${verb}`,
      hint: "(recomendado)",
      color: "\x1b[32m",
    },
    { label: `Não — ${verb} sem backup`, hint: "", color: "\x1b[31m" },
  ];
  const lines = [];
  lines.push(`\x1b[36m? \x1b[1mFazer backup antes de ${verb}?\x1b[0m`);
  lines.push(
    "\x1b[90m  ↑↓ navegar  |  Enter confirmar  |  Tab voltar  |  Ctrl+C cancelar\x1b[0m"
  );
  lines.push("");
  opts.forEach((o, i) => {
    const isCursor = cursor === i;
    const arrow = isCursor ? "\x1b[36m❯\x1b[0m" : " ";
    const bullet = isCursor ? "\x1b[36m◉\x1b[0m" : "\x1b[90m◯\x1b[0m";
    const label = isCursor ? `${o.color}${o.label}\x1b[0m` : `\x1b[1m${o.label}\x1b[0m`;
    const hint = o.hint ? `  \x1b[90m${o.hint}\x1b[0m` : "";
    lines.push(`  ${arrow} ${bullet} ${label}${hint}`);
  });
  return lines;
}

async function promptBackupChoice(verb) {
  return new Promise((resolve) => {
    let cursor = 0; // 0 = sim (default), 1 = não

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() => renderBackupChoice(cursor, verb));
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (key.name === "up" || key.name === "down") {
        cursor = cursor === 0 ? 1 : 0;
      } else if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm", backup: cursor === 0 });
        return;
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "back" });
        return;
      } else if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ─── Confirmação estática (Enter/Tab) — recebe as linhas já renderizadas ───────

async function promptConfirm(lines) {
  return new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    process.stdout.write(lines.join("\n"));

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm" });
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "back" });
      } else if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
      }
    };

    process.stdin.on("keypress", handler);
  });
}

// ─── Confirmação final por digitação do ID do projeto (import + delete) ────────
// Mecânica de "apagar repo no GitHub": só libera digitando o project_id exato.
// renderFn(expected, value, mismatch) -> linhas (cada fluxo tem o seu texto).

async function promptTypeConfirm(expected, renderFn) {
  return new Promise((resolve) => {
    let value = "";
    let mismatch = false;

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() => renderFn(expected, value, mismatch));
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (str, key) => {
      if (!key) return;

      if (isEnter(key)) {
        if (value === expected) {
          process.stdout.write("\n\n");
          cleanup();
          resolve({ action: "confirm" });
          return;
        }
        mismatch = true;
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "back" });
        return;
      } else if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      } else if (key.name === "backspace") {
        value = value.slice(0, -1);
        mismatch = false;
      } else if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
        value += str;
        mismatch = false;
      } else {
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Menu inicial: escolher a ação
// ═══════════════════════════════════════════════════════════════════════════════

const ACTIONS = [
  { id: "export", label: "Exportar", hint: "lê o Firestore e salva um .json em backups/", color: "\x1b[32m" },
  { id: "import", label: "Importar", hint: "grava um .json da pasta export/ no Firestore", color: "\x1b[36m" },
  { id: "delete", label: "Apagar", hint: "apaga coleções inteiras do Firestore", color: "\x1b[31m" },
];

function renderActionMenu(cursor) {
  const lines = [];
  lines.push("\x1b[36m? \x1b[1mO que você quer fazer?\x1b[0m");
  lines.push("\x1b[90m  ↑↓ navegar  |  Enter confirmar  |  q / Ctrl+C sair\x1b[0m");
  lines.push("");
  ACTIONS.forEach((a, i) => {
    const isCursor = cursor === i;
    const arrow = isCursor ? "\x1b[36m❯\x1b[0m" : " ";
    const bullet = isCursor ? "\x1b[36m◉\x1b[0m" : "\x1b[90m◯\x1b[0m";
    const label = isCursor ? `${a.color}${a.label}\x1b[0m` : `\x1b[1m${a.label}\x1b[0m`;
    lines.push(`  ${arrow} ${bullet} ${label}  \x1b[90m${a.hint}\x1b[0m`);
  });
  return lines;
}

async function selectAction() {
  return new Promise((resolve) => {
    let cursor = 0;

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() => renderActionMenu(cursor));
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (key.name === "up") {
        cursor = cursor <= 0 ? ACTIONS.length - 1 : cursor - 1;
      } else if (key.name === "down") {
        cursor = cursor >= ACTIONS.length - 1 ? 0 : cursor + 1;
      } else if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: ACTIONS[cursor].id });
        return;
      } else if (key.name === "q" || (key.name === "c" && key.ctrl)) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "quit" });
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Fluxo: EXPORTAR
// ═══════════════════════════════════════════════════════════════════════════════

function renderNamePrompt(name) {
  const lines = [];
  lines.push("\x1b[36m? \x1b[1mNome do backup\x1b[0m");
  lines.push(
    "\x1b[90m  Tab sair  |  Ctrl+C cancelar  |  Enter confirmar (vazio = nome padrão)\x1b[0m"
  );
  lines.push("");
  lines.push(`  \x1b[90mPadrão: ${defaultBackupName()}\x1b[0m`);
  lines.push("");
  lines.push(`  \x1b[36m›\x1b[0m ${name}\x1b[7m \x1b[0m`);
  return lines;
}

async function promptBackupName() {
  cls();
  printHeader();

  return new Promise((resolve) => {
    let name = "";

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const draw = makeRenderer(() => renderNamePrompt(name));
    draw();

    const handler = (str, key) => {
      if (!key) return;

      if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm", name: name.trim() });
        return;
      }
      if (key.name === "tab" || (key.name === "c" && key.ctrl)) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      }
      if (key.name === "backspace") {
        name = name.slice(0, -1);
      } else if (str && !key.ctrl && !key.meta && str.length === 1 && str >= " ") {
        name += str;
      } else {
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

async function runExport() {
  cls();
  printHeader();
  console.log("\x1b[90mBuscando coleções...\x1b[0m");

  const collections = await db.listCollections();
  const colIds = collections.map((c) => c.id);

  if (colIds.length === 0) {
    console.log("Nenhuma coleção encontrada.");
    process.exit(0);
  }

  process.stdout.write("\x1b[1A\x1b[K");

  let chosen = [];
  let backupName = "";
  let selectedSet = new Set();

  while (true) {
    cls();
    printHeader();
    const sel = await selectCollections(colIds, {
      title: "Selecione as coleções para exportar",
      enterVerb: "confirmar",
      initialSelected: selectedSet,
    });
    if (sel.action === "cancel") cancel();

    chosen = sel.selected;
    if (chosen.length === 0) {
      console.log("Nenhuma coleção selecionada. Encerrando.");
      process.exit(0);
    }

    selectedSet = new Set(chosen);

    const nameResult = await promptBackupName();
    if (nameResult.action === "cancel") cancel();

    backupName = nameResult.name || defaultBackupName();
    break;
  }

  cls();
  printHeader();
  console.log(`\x1b[36mExportando ${chosen.length} coleção(ões)...\x1b[0m\n`);

  const backup = {};
  for (const [index, colId] of chosen.entries()) {
    const collectionProgress = `${index + 1} / ${chosen.length}`;
    process.stdout.write(`  ${collectionProgress} colecao | 0 / ? docs exportados | ${colId}`);
    backup[colId] = await exportCollection(db.collection(colId), (processed, total) => {
      process.stdout.write(
        `\r\x1b[K  ${collectionProgress} colecao | ${processed} / ${total} docs exportados | ${colId}`
      );
    });
    process.stdout.write(
      `\r\x1b[K  \x1b[32mOK\x1b[0m ${collectionProgress} colecao | ${colId}\n`
    );
  }

  const newBackup = JSON.stringify(backup, null, 2);
  const fileName = `${sanitizeFilename(backupName)}.json`;

  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUPS_DIR, fileName), newBackup);
  console.log(`\n\x1b[32mBackup salvo em backups/${fileName}\x1b[0m\n`);
  process.exit(0);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Fluxo: APAGAR
// ═══════════════════════════════════════════════════════════════════════════════

function renderDeleteConfirm(selected, backupName) {
  const lines = [];
  lines.push("\x1b[36m? \x1b[1mConfirmar exclusão\x1b[0m");
  lines.push("\x1b[90m  Enter confirmar  |  Tab voltar  |  Ctrl+C cancelar\x1b[0m");
  lines.push("");
  lines.push(
    "  \x1b[31mAs coleções abaixo serão apagadas por completo, incluindo documentos e subcoleções.\x1b[0m"
  );
  lines.push(`  \x1b[90mBackup automático:\x1b[0m backups/${backupName}`);
  lines.push("");
  selected.forEach((colId) => lines.push(`  \x1b[31m• ${colId}\x1b[0m`));
  return lines;
}

function renderDeleteTypeConfirm(expected, value, mismatch) {
  const matches = value === expected;
  const lines = [];
  lines.push("\x1b[31m? \x1b[1mConfirmação final\x1b[0m");
  lines.push("\x1b[90m  Enter confirmar  |  Tab voltar  |  Ctrl+C cancelar\x1b[0m");
  lines.push("");
  lines.push("  \x1b[31mEsta ação apaga definitivamente as coleções selecionadas.\x1b[0m");
  lines.push("  Para confirmar, digite o ID do projeto abaixo:");
  lines.push("");
  lines.push(`  \x1b[90m${expected}\x1b[0m \x1b[90m(banco ${databaseId})\x1b[0m`);
  lines.push("");
  lines.push(
    `  \x1b[36m›\x1b[0m ${value.length === 0 ? "" : matches ? "\x1b[32m" : "\x1b[31m"}${value}\x1b[0m\x1b[7m \x1b[0m`
  );
  if (mismatch) {
    lines.push("");
    lines.push("  \x1b[31m✕ O texto digitado não confere.\x1b[0m");
  } else if (matches && value.length > 0) {
    lines.push("");
    lines.push("  \x1b[32m✓ Confere. Pressione Enter para deletar.\x1b[0m");
  }
  return lines;
}

async function runDelete() {
  cls();
  printHeader();
  console.log("\x1b[90mBuscando coleções...\x1b[0m");

  const collections = await db.listCollections();
  const colIds = collections.map((c) => c.id).sort((a, b) => a.localeCompare(b));

  if (colIds.length === 0) {
    console.log("Nenhuma coleção encontrada.");
    process.exit(0);
  }

  process.stdout.write("\x1b[1A\x1b[K");

  let chosen = [];
  let selectedSet = new Set();
  let backupName = "";
  let doBackup = false;

  while (true) {
    cls();
    printHeader();
    const selection = await selectCollections(colIds, {
      title: "Selecione as coleções para apagar",
      enterVerb: "avançar",
      allSuffix: "(= esvaziar o banco)",
      initialSelected: selectedSet,
    });
    if (selection.action === "cancel") cancel();

    chosen = selection.selected;
    if (chosen.length === 0) {
      console.log("Nenhuma coleção selecionada. Encerrando.");
      process.exit(0);
    }

    selectedSet = new Set(chosen);
    backupName = autoBackupName("auto-delete");

    cls();
    printHeader();
    const confirm = await promptConfirm(renderDeleteConfirm(chosen, backupName));
    if (confirm.action === "cancel") cancel();
    if (confirm.action === "back") continue;

    cls();
    printHeader();
    const backupChoice = await promptBackupChoice("apagar");
    if (backupChoice.action === "cancel") cancel();
    if (backupChoice.action === "back") continue;
    doBackup = backupChoice.backup;

    cls();
    printHeader();
    const typed = await promptTypeConfirm(projectId, renderDeleteTypeConfirm);
    if (typed.action === "cancel") cancel();
    if (typed.action === "back") continue;

    break;
  }

  cls();
  printHeader();
  if (doBackup) {
    console.log(`\x1b[36mSalvando backup de ${chosen.length} coleção(ões)...\x1b[0m\n`);

    const backup = {};
    for (const colId of chosen) {
      process.stdout.write(`  ⏳ ${colId}...`);
      backup[colId] = await exportCollection(db.collection(colId));
      process.stdout.write(`\r\x1b[K  \x1b[32m✓\x1b[0m ${colId}\n`);
    }

    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(BACKUPS_DIR, backupName),
      JSON.stringify(backup, null, 2)
    );

    console.log(`\n\x1b[32mBackup salvo em backups/${backupName}\x1b[0m\n`);
  } else {
    console.log("\x1b[33mBackup ignorado por escolha do usuário.\x1b[0m\n");
  }

  console.log(`\x1b[31mApagando ${chosen.length} coleção(ões)...\x1b[0m\n`);

  for (const colId of chosen) {
    process.stdout.write(`  🗑 ${colId}...`);
    await db.recursiveDelete(db.collection(colId));
    process.stdout.write(`\r\x1b[K  \x1b[31m✕\x1b[0m ${colId} \x1b[90m(apagada)\x1b[0m\n`);
  }

  console.log("\n\x1b[32mColeções apagadas com sucesso.\x1b[0m\n");
  process.exit(0);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Fluxo: IMPORTAR
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Seletor de arquivo (lista plana de export/) ──────────────────────────────

function renderFileList(files, cursor) {
  const lines = [];
  lines.push("\x1b[36m? \x1b[1mSelecione o arquivo para importar\x1b[0m");
  lines.push(
    "\x1b[90m  ↑↓ navegar  |  Enter selecionar  |  Tab voltar (modo)  |  Ctrl+C cancelar\x1b[0m"
  );
  lines.push("");

  files.forEach((f, i) => {
    const isCursor = cursor === i;
    const arrow = isCursor ? "\x1b[36m❯\x1b[0m" : " ";
    const bullet = isCursor ? "\x1b[36m◉\x1b[0m" : "\x1b[90m◯\x1b[0m";
    const fName = isCursor ? `\x1b[36m${f.name}\x1b[0m` : f.name;
    const meta = `\x1b[90m${formatBytes(f.size)} · ${f.mtime.toLocaleString(
      "pt-BR"
    )}\x1b[0m`;
    lines.push(`  ${arrow} ${bullet} ${fName}  ${meta}`);
  });

  return lines;
}

async function selectFile(files) {
  return new Promise((resolve) => {
    let cursor = 0;

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() => renderFileList(files, cursor));
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      } else if (key.name === "up") {
        cursor = cursor <= 0 ? files.length - 1 : cursor - 1;
      } else if (key.name === "down") {
        cursor = cursor >= files.length - 1 ? 0 : cursor + 1;
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "back" }); // volta para a seleção de modo
        return;
      } else if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm", fileName: files[cursor].name });
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ─── Seleção de modo ──────────────────────────────────────────────────────────

// Tabela comparativa dos modos (exibida ao apertar "h" na seleção de modo).
function modesHelpTable() {
  // Colunas de campo (por documento), comparando o JSON com o doc no banco:
  //  - Só no doc:   campo existe no doc mas NÃO no JSON
  //  - Em ambos:    campo existe no doc E no JSON (conflito de valor)
  //  - Só no JSON:  campo existe no JSON mas NÃO no doc
  const header = ["Modo", "Apaga antes", "Doc fora", "Só no doc", "Em ambos", "Só no JSON", "Importa"];
  // Agrupadas por escopo, espelhando os cabeçalhos do menu de seleção.
  const groups = [
    {
      scope: "field",
      rows: [
        ["Merge", "nada", "mantém", "mantém", "sobrescreve", "adiciona", "sim"],
        ["Atualizar campos", "nada", "mantém", "mantém", "atualiza", "ignora", "sim"],
        ["Inserir campos", "nada", "mantém", "mantém", "mantém", "adiciona", "sim"],
      ],
    },
    {
      scope: "doc",
      rows: [
        ["Sobrescrever docs", "nada", "mantém", "apaga", "sobrescreve", "adiciona", "sim"],
        ["Espelhar coleção", "docs fora", "apaga", "apaga", "sobrescreve", "adiciona", "sim"],
        ["Recriar coleção", "a coleção", "apaga", "apaga", "do JSON", "adiciona", "sim"],
      ],
    },
    {
      scope: "db",
      rows: [["Restaurar banco", "o banco todo", "apaga", "apaga", "do JSON", "adiciona", "sim"]],
    },
  ];
  const w = [19, 14, 10, 11, 13, 12, 8];
  const lines = [];
  lines.push("  \x1b[1mDiferença entre os modos\x1b[0m");
  lines.push(`\x1b[90m  ${header.map((c, j) => c.padEnd(w[j])).join("")}\x1b[0m`);
  groups.forEach((g) => {
    lines.push(`  \x1b[90m── ${SCOPE_LABELS[g.scope]} ──\x1b[0m`);
    g.rows.forEach((r) => {
      lines.push("  " + r.map((c, j) => c.padEnd(w[j])).join(""));
    });
  });
  lines.push("");
  lines.push(
    "  \x1b[90m• Doc fora: documento que existe no banco mas não no arquivo.\x1b[0m"
  );
  lines.push(
    "  \x1b[90m• Só no doc / Em ambos / Só no JSON: campos do documento conforme\x1b[0m"
  );
  lines.push(
    "  \x1b[90m  estejam só no banco, nos dois lados, ou só no arquivo.\x1b[0m"
  );
  lines.push(
    "  \x1b[90m• \x1b[36mAtualizar campos\x1b[90m = só mexe no que já existe; \x1b[35mInserir campos\x1b[90m = só preenche o que falta.\x1b[0m"
  );
  lines.push(
    "  \x1b[90m• \x1b[33mSobrescrever\x1b[90m mexe só nos docs listados; \x1b[33mEspelhar\x1b[90m também apaga os que sobraram.\x1b[0m"
  );
  return lines;
}

function renderModes(cursor, showHelp) {
  const lines = [];
  lines.push("\x1b[36m? \x1b[1mSelecione o modo de importação\x1b[0m");
  lines.push(
    "\x1b[90m  ↑↓ navegar  |  Enter confirmar  |  h ajuda  |  Tab voltar  |  Ctrl+C cancelar\x1b[0m"
  );
  lines.push("");

  let lastScope = null;
  MODES.forEach((m, i) => {
    if (m.scope !== lastScope) {
      if (lastScope !== null) lines.push("");
      lines.push(`  \x1b[90m── ${SCOPE_LABELS[m.scope]} ──\x1b[0m`);
      lastScope = m.scope;
    }
    const isCursor = cursor === i;
    const arrow = isCursor ? "\x1b[36m❯\x1b[0m" : " ";
    const bullet = isCursor ? "\x1b[36m◉\x1b[0m" : "\x1b[90m◯\x1b[0m";
    const label = isCursor ? `${m.color}${m.label}\x1b[0m` : `\x1b[1m${m.label}\x1b[0m`;
    lines.push(`  ${arrow} ${bullet} ${label}  \x1b[90m${m.hint}\x1b[0m`);
  });

  lines.push("");
  if (showHelp) {
    lines.push(...modesHelpTable());
  } else {
    lines.push(
      "  \x1b[90m-help · aperte \x1b[1mh\x1b[0m\x1b[90m para ver a diferença entre os modos\x1b[0m"
    );
  }

  return lines;
}

async function selectMode() {
  return new Promise((resolve) => {
    let cursor = 0;
    let showHelp = false;

    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const draw = makeRenderer(() => renderModes(cursor, showHelp));
    draw();

    const cleanup = () => {
      process.stdin.setRawMode(false);
      process.stdin.removeListener("keypress", handler);
    };

    const handler = (_, key) => {
      if (!key) return;

      if (key.name === "up") {
        cursor = cursor <= 0 ? MODES.length - 1 : cursor - 1;
      } else if (key.name === "down") {
        cursor = cursor >= MODES.length - 1 ? 0 : cursor + 1;
      } else if (key.name === "h") {
        showHelp = !showHelp;
      } else if (isEnter(key)) {
        process.stdout.write("\n\n");
        cleanup();
        resolve({ action: "confirm", mode: MODES[cursor].id });
        return;
      } else if (key.name === "tab") {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "back" });
        return;
      } else if (key.name === "c" && key.ctrl) {
        process.stdout.write("\n");
        cleanup();
        resolve({ action: "cancel" });
        return;
      }

      draw();
    };

    process.stdin.on("keypress", handler);
  });
}

// ─── Confirmação da importação (dir / arquivo / modo / dry-run) ────────────────

function renderImportConfirm(dirId, fileName, colIds, dbColIds, previewLines) {
  const m = modeMeta(mode);

  const lines = [];
  lines.push("\x1b[36m? \x1b[1mConfirmar importação\x1b[0m");
  lines.push("\x1b[90m  Enter confirmar  |  Tab voltar (nada é gravado)  |  Ctrl+C cancelar\x1b[0m");
  lines.push("");
  lines.push(`  \x1b[90mDiretório:\x1b[0m ${dirId}`);
  lines.push(`  \x1b[90mArquivo:\x1b[0m   ${fileName}`);
  lines.push(`  \x1b[90mModo:\x1b[0m      ${m.color}${m.label}\x1b[0m`);
  if (previewLines && previewLines.length) {
    lines.push("");
    previewLines.forEach((l) => lines.push(`  ${l}`));
  }
  if (mode === "update") {
    lines.push("");
    lines.push(
      "  \x1b[36mℹ  Só os campos que JÁ existem no documento serão atualizados.\x1b[0m"
    );
    lines.push("  \x1b[36m   Campos novos do JSON são ignorados.\x1b[0m");
  } else if (mode === "insert") {
    lines.push("");
    lines.push(
      "  \x1b[35mℹ  Só os campos que NÃO existem no documento serão inseridos.\x1b[0m"
    );
    lines.push("  \x1b[35m   Campos já existentes não são alterados.\x1b[0m");
  } else if (mode === "replace") {
    lines.push("");
    lines.push(
      "  \x1b[33m⚠  Campos ausentes no JSON serão apagados de cada documento.\x1b[0m"
    );
  } else if (mode === "mirror") {
    lines.push("");
    lines.push(
      "  \x1b[33m⚠  As coleções abaixo ficarão idênticas ao JSON: documentos fora"
    );
    lines.push("     do JSON serão APAGADOS e os listados, sobrescritos:\x1b[0m");
    colIds.forEach((c) => lines.push(`       \x1b[33m• ${c}\x1b[0m`));
  } else if (mode === "recreate") {
    lines.push("");
    lines.push(
      "  \x1b[31m⚠  As coleções abaixo serão APAGADAS por completo (todos os"
    );
    lines.push(
      "     documentos e subcoleções) antes de inserir do zero:\x1b[0m"
    );
    colIds.forEach((c) => lines.push(`       \x1b[31m• ${c}\x1b[0m`));
  } else if (mode === "wipe") {
    lines.push("");
    lines.push(
      "  \x1b[1;91m⚠  O BANCO INTEIRO será APAGADO. TODAS as coleções abaixo"
    );
    lines.push(
      "     (inclusive as que NÃO estão no JSON) serão removidas por completo"
    );
    lines.push("     antes de inserir do zero:\x1b[0m");
    dbColIds.forEach((c) => {
      const lost = !colIds.includes(c);
      const tag = lost ? "  \x1b[33m← fora do JSON, não será recriada\x1b[0m" : "";
      lines.push(`       \x1b[91m• ${c}\x1b[0m${tag}`);
    });
  }
  return lines;
}

function renderImportTypeConfirm(expected, value, mismatch) {
  const m = modeMeta(mode);
  const matches = value === expected;
  let warn, action;
  if (mode === "wipe") {
    warn = "Esta ação APAGA O BANCO INTEIRO (todas as coleções) e insere do zero.";
    action = "restaurar o banco";
  } else if (mode === "recreate") {
    warn = "Esta ação APAGA as coleções inteiras e insere do zero.";
    action = "recriar";
  } else if (mode === "mirror") {
    warn = "Esta ação deixa a coleção idêntica ao JSON e APAGA os documentos que sobraram.";
    action = "espelhar";
  } else {
    warn = "Esta ação sobrescreve os documentos por completo.";
    action = "substituir";
  }

  const lines = [];
  lines.push(`${m.color}? \x1b[1mConfirmação final — modo ${m.label}\x1b[0m`);
  lines.push("\x1b[90m  Enter confirmar  |  Tab voltar  |  Ctrl+C cancelar\x1b[0m");
  lines.push("");
  lines.push(`  ${m.color}${warn}\x1b[0m`);
  lines.push("  Para confirmar o projeto-alvo, digite o ID do projeto abaixo:");
  lines.push("");
  lines.push(`  \x1b[90m${expected}\x1b[0m \x1b[90m(banco ${databaseId})\x1b[0m`);
  lines.push("");
  const inputColor = value.length === 0 ? "" : matches ? "\x1b[32m" : "\x1b[31m";
  lines.push(`  \x1b[36m›\x1b[0m ${inputColor}${value}\x1b[0m\x1b[7m \x1b[0m`);
  if (mismatch) {
    lines.push("");
    lines.push("  \x1b[31m✗ O texto não confere com o ID do projeto.\x1b[0m");
  } else if (matches && value.length > 0) {
    lines.push("");
    lines.push(`  \x1b[32m✓ Confere. Pressione Enter para ${action}.\x1b[0m`);
  }
  return lines;
}

// ─── Firestore: dry-run e gravação ────────────────────────────────────────────

// Dry-run: calcula o impacto SEM gravar nada, lendo só os IDs dos documentos
// (listDocuments). Contagem no nível superior das coleções; subcoleções entram
// na operação real. Falhas aqui não bloqueiam — runImport trata num try/catch.
async function previewPlan(backup, colIds, dbColIds) {
  const totalJsonDocs = colIds.reduce(
    (s, c) => s + Object.keys(backup[c] || {}).length,
    0
  );

  if (mode === "wipe") {
    return [
      `\x1b[90mImpacto:\x1b[0m apaga ${dbColIds.length} coleção(ões) do banco · recria ${colIds.length} do JSON · insere ${totalJsonDocs} doc(s)`,
      "\x1b[90m(nível superior; subcoleções incluídas na operação)\x1b[0m",
    ];
  }

  let create = 0;
  let over = 0;
  let del = 0;
  for (const col of colIds) {
    const jsonIds = Object.keys(backup[col] || {});
    const existingIds = (await db.collection(col).listDocuments()).map((d) => d.id);
    if (mode === "recreate") {
      del += existingIds.length;
      create += jsonIds.length;
      continue;
    }
    const existing = new Set(existingIds);
    for (const id of jsonIds) {
      if (existing.has(id)) over += 1;
      else create += 1;
    }
    if (mode === "mirror") {
      const json = new Set(jsonIds);
      for (const id of existingIds) if (!json.has(id)) del += 1;
    }
  }

  const parts = [`coleções: ${colIds.length}`, `criar: ${create}`];
  if (mode !== "recreate") parts.push(`já existentes: ${over}`);
  if (mode === "mirror" || mode === "recreate") parts.push(`apagar: ${del}`);
  return [
    `\x1b[90mImpacto:\x1b[0m ${parts.join(" · ")}`,
    "\x1b[90m(nível superior; subcoleções incluídas na operação)\x1b[0m",
  ];
}

async function importCollection(colRef, data) {
  // mirror: deixa a coleção idêntica ao JSON — apaga os documentos que existem
  // no banco mas não estão no JSON. Como importCollection recorre nas
  // subcoleções com o mesmo modo, a poda acontece em todos os níveis.
  if (mode === "mirror") {
    const keep = new Set(Object.keys(data));
    const existing = await colRef.listDocuments();
    for (const ref of existing) {
      if (!keep.has(ref.id)) await db.recursiveDelete(ref);
    }
  }

  for (const [docId, docData] of Object.entries(data)) {
    // Subcoleções vêm explicitamente sob a chave reservada (escrita pelo export).
    // Todo o resto são campos — sem heurística, então mapa-de-mapas não é
    // confundido com subcoleção.
    const { [SUBCOLLECTIONS_KEY]: subCollections = {}, ...fields } = docData;

    const docRef = colRef.doc(docId);

    // Modos que filtram os campos do JSON pela existência no doc atual. Ambos
    // são não-destrutivos (gravam sempre com merge, nunca apagam outros campos):
    //  - update: grava SÓ os campos que JÁ existem no doc (atualiza/sobrescreve)
    //            e ignora os campos novos do JSON;
    //  - insert: grava SÓ os campos que NÃO existem no doc (preenche o que falta)
    //            e ignora os que cairiam por cima de um valor já existente.
    let fieldsToWrite = fields;
    let useMerge = mode === "merge";

    if (mode === "update" || mode === "insert") {
      const snap = await docRef.get();
      const existing = snap.exists ? snap.data() : {};
      fieldsToWrite = {};
      for (const [key, value] of Object.entries(fields)) {
        const fieldExists = Object.prototype.hasOwnProperty.call(existing, key);
        if (mode === "update" ? fieldExists : !fieldExists) {
          fieldsToWrite[key] = value;
        }
      }
      useMerge = true; // sempre merge: preserva os demais campos do documento
    }

    if (Object.keys(fieldsToWrite).length > 0) {
      await docRef.set(revive(admin, db, fieldsToWrite), ...(useMerge ? [{ merge: true }] : []));
    } else if (!useMerge) {
      await docRef.set({});
    } else if (Object.keys(subCollections).length > 0) {
      // Doc sem campos a gravar mas com subcoleções: set({}, {merge:true}) não
      // materializa o doc-pai, então ele ficaria "missing" e a coleção não
      // apareceria em queries. Cria o doc vazio só se ainda não existir (não
      // sobrescreve nada nos modos não-destrutivos).
      const snap = await docRef.get();
      if (!snap.exists) await docRef.set({});
    }

    for (const [subColId, subColData] of Object.entries(subCollections)) {
      await importCollection(docRef.collection(subColId), subColData);
    }
  }
}

function listJsonFiles(dirId) {
  const dirPath = path.join(__dirname, dirId);
  if (!fs.existsSync(dirPath)) return [];

  return fs
    .readdirSync(dirPath)
    .filter((f) => f.toLowerCase().endsWith(".json"))
    .map((f) => {
      const stat = fs.statSync(path.join(dirPath, f));
      return { name: f, size: stat.size, mtime: stat.mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

async function runImport() {
  let dirId = "";
  let fileName = "";
  let backup = null;
  let colIds = [];
  let dbColIds = [];
  let doBackup = false;

  while (true) {
    mode = null;
    dirId = "";
    fileName = "";
    backup = null;
    colIds = [];
    doBackup = false;

    // 1. Seleção de modo (primeiro passo — define o comportamento da gravação)
    cls();
    printHeader();
    const modeRes = await selectMode();
    if (modeRes.action === "cancel" || modeRes.action === "back") cancel();

    mode = modeRes.mode;
    const meta = modeMeta(mode);

    // 2. Seleção de arquivo (todos os modos importam de um JSON em export/).
    // 1 arquivo → seleção automática; vários → lista.
    const files = listJsonFiles(EXPORT_DIR);

    if (files.length === 0) {
      cls();
      printHeader();
      console.log(`\x1b[31m✗ Nenhum arquivo .json em ${EXPORT_DIR}/.\x1b[0m\n`);
      await pressAnyKey("Pressione qualquer tecla para voltar...");
      continue; // volta para a seleção de modo
    }

    dirId = EXPORT_DIR;

    if (files.length === 1) {
      fileName = files[0].name; // único arquivo → já é o selecionado
    } else {
      cls();
      printHeader();
      const sel = await selectFile(files);
      if (sel.action === "cancel") cancel();
      if (sel.action === "back") continue; // volta para a seleção de modo
      fileName = sel.fileName;
    }

    // Lê e valida o JSON já aqui (para conhecer as coleções e falhar cedo)
    const filePath = path.join(__dirname, dirId, fileName);
    try {
      backup = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      cls();
      printHeader();
      console.log(`\x1b[31m✗ JSON inválido em ${dirId}/${fileName}:\x1b[0m`);
      console.log(`  \x1b[90m${e.message}\x1b[0m\n`);
      await pressAnyKey("Pressione qualquer tecla para voltar...");
      continue;
    }
    colIds = Object.keys(backup);

    // O modo Restaurar banco (wipe) lista as coleções vivas do banco.
    if (meta.wipesDb) {
      cls();
      printHeader();
      console.log("\x1b[90mBuscando coleções do banco...\x1b[0m");
      dbColIds = (await db.listCollections()).map((c) => c.id);
    }

    // 3. Confirmação (com dry-run: pré-visualiza o impacto sem gravar nada)
    cls();
    printHeader();
    console.log("\x1b[90mCalculando impacto...\x1b[0m");
    let previewLines;
    try {
      previewLines = await previewPlan(backup, colIds, dbColIds);
    } catch (e) {
      previewLines = [`\x1b[90m(não foi possível calcular o impacto: ${e.message})\x1b[0m`];
    }
    cls();
    printHeader();
    const confirm = await promptConfirm(
      renderImportConfirm(dirId, fileName, colIds, dbColIds, previewLines)
    );
    if (confirm.action === "cancel") cancel();
    if (confirm.action === "back") continue;

    // 4. Escolha de backup: oferecida em TODOS os modos (destrutivos ou não),
    // padrão = sim. Nos modos não-destrutivos faz só um snapshot de segurança.
    {
      cls();
      printHeader();
      const bk = await promptBackupChoice("continuar");
      if (bk.action === "cancel") cancel();
      if (bk.action === "back") continue;
      doBackup = bk.backup;
    }

    // 5. Confirmação final por digitação (modos destrutivos)
    if (meta.danger) {
      cls();
      printHeader();
      const typed = await promptTypeConfirm(projectId, renderImportTypeConfirm);
      if (typed.action === "cancel") cancel();
      if (typed.action === "back") continue;
    }

    break;
  }

  // 6. Execução
  cls();
  printHeader();

  // Backup opcional (escolhido na etapa anterior), disponível em todos os modos.
  // Escopo: banco inteiro no modo wipe; só as coleções do JSON nos demais
  // (merge/update/insert/replace/mirror/recreate). No mirror, o backup da coleção
  // inclui os docs que serão podados, permitindo recuperação.
  if (doBackup) {
    const targets = modeMeta(mode).wipesDb ? dbColIds : colIds;
    if (targets.length > 0) {
      console.log(`\x1b[36m💾 Backup (${targets.length} coleção(ões))...\x1b[0m`);
      const snapshot = {};
      for (const colId of targets) {
        process.stdout.write(`  ⏳ ${colId}...`);
        snapshot[colId] = await exportCollection(db.collection(colId));
        process.stdout.write(`\r\x1b[K  \x1b[32m✔\x1b[0m ${colId}\n`);
      }
      fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      const backupName = autoBackupName(`auto-${mode}`);
      fs.writeFileSync(
        path.join(BACKUPS_DIR, backupName),
        JSON.stringify(snapshot, null, 2)
      );
      console.log(`  \x1b[32m✅ Backup salvo em backups/${backupName}\x1b[0m\n`);
    } else {
      console.log("\x1b[90m💾 Nada para backup (vazio).\x1b[0m\n");
    }
  }

  // Deleção total do banco (modo Restaurar banco / wipe).
  if (modeMeta(mode).wipesDb) {
    console.log(`\x1b[1;91m🧨 Restaurando o banco (${dbColIds.length} coleção(ões))...\x1b[0m`);
    for (const colId of dbColIds) {
      process.stdout.write(`  🗑️  apagando ${colId}...`);
      await db.recursiveDelete(db.collection(colId));
      process.stdout.write(`\r\x1b[K  \x1b[91m🗑\x1b[0m ${colId} \x1b[90m(apagada)\x1b[0m\n`);
    }
    console.log("");
  }

  // Importação (todos os modos reimportam a partir do JSON).
  console.log(
    `\x1b[36m📥 Importando ${colIds.length} coleção(ões) de ${dirId}/${fileName}...\x1b[0m\n`
  );
  for (const colId of colIds) {
    if (mode === "recreate") {
      process.stdout.write(`  🗑️  apagando ${colId}...`);
      await db.recursiveDelete(db.collection(colId));
      process.stdout.write(`\r\x1b[K  \x1b[31m🗑\x1b[0m ${colId} \x1b[90m(apagada)\x1b[0m\n`);
    }
    process.stdout.write(`  ⏳ ${colId}...`);
    await importCollection(db.collection(colId), backup[colId]);
    process.stdout.write(`\r\x1b[K  \x1b[32m✔\x1b[0m ${colId}\n`);
  }

  console.log("\n\x1b[32m✅ Importação concluída!\x1b[0m\n");
  process.exit(0);
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Dispatcher
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  // Atalho opcional: `node firestore.js export|import|delete` pula o menu.
  const arg = (process.argv[2] || "").toLowerCase();
  let action = ["export", "import", "delete"].includes(arg) ? arg : null;

  if (!action) {
    mode = null;
    screenTitle = "Firestore Control";
    cls();
    printHeader();
    const res = await selectAction();
    if (res.action === "quit") cancel();
    action = res.action;
  }

  if (action === "export") {
    screenTitle = "Firestore Export";
    mode = null;
    await runExport();
  } else if (action === "import") {
    screenTitle = "Firestore Import";
    await runImport();
  } else if (action === "delete") {
    screenTitle = "Firestore Delete";
    mode = null;
    await runDelete();
  }
}

// Portao: so roda se o doctor estiver 100% batendo.
preflight()
  .then((ctx) => {
    admin = ctx.admin;
    db = ctx.db;
    projectId = ctx.projectId;
    databaseId = ctx.databaseId;
    return main();
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
