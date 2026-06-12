const fs = require("fs");
const path = require("path");

// doctor.js — diagnostico no estilo "flutter doctor".
// Verifica se o ambiente esta pronto para rodar export/import/delete e,
// quando algo falha, explica exatamente o que fazer para corrigir.
//
// Tambem funciona como "portao" (preflight): firestore.js (export/import/delete)
// chama preflight() antes de qualquer acao. Se o ambiente nao estiver 100%,
// o script para e mostra o diagnostico. So roda quando tudo bate.
//
// Importante: nao damos require em "firebase-admin" nem no serviceAccount no
// topo do arquivo de proposito. O doctor precisa funcionar JUSTAMENTE quando
// essas coisas estao faltando — por isso carregamos tudo de forma preguicosa
// dentro de cada teste, protegido por try/catch.

function cls() {
  console.clear();
}

const ROOT = __dirname;
const KEY_PATH = path.join(ROOT, "serviceAccount.json");
const MIN_NODE_MAJOR = 18;
const CONNECT_TIMEOUT_MS = 15000;

// Banco-alvo. Vazio => Firestore "(default)"; defina para usar um named database.
const DB_ENV_VAR = "FIRESTORE_DATABASE_ID";
function resolveDatabaseId() {
  return (process.env[DB_ENV_VAR] || "").trim() || "(default)";
}

// ─── Cores / icones ──────────────────────────────────────────────────────────

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  gray: (s) => `\x1b[90m${s}\x1b[0m`,
};

const ICON = {
  ok: `[${c.green("✓")}]`,
  fail: `[${c.red("✗")}]`,
  warn: `[${c.yellow("!")}]`,
  skip: `[${c.gray("-")}]`,
};

// Resultado padronizado de cada teste.
// status: "ok" | "fail" | "warn" | "skip"
function result(status, title, { detail, problem, fix } = {}) {
  return { status, title, detail, problem, fix };
}

function printResult(r) {
  const detail = r.detail ? `  ${c.gray(`(${r.detail})`)}` : "";
  console.log(`${ICON[r.status]} ${r.title}${detail}`);

  if (r.problem) {
    console.log(`    ${c.yellow("! " + r.problem)}`);
  }
  if (r.fix && r.fix.length) {
    console.log(`    ${c.cyan("→ Como corrigir:")}`);
    r.fix.forEach((step) => console.log(`      ${step}`));
  }
}

// ─── Testes ──────────────────────────────────────────────────────────────────

function checkNode() {
  const version = process.versions.node;
  const major = parseInt(version.split(".")[0], 10);

  if (major >= MIN_NODE_MAJOR) {
    return result("ok", "Node.js", { detail: `v${version}` });
  }

  return result("fail", "Node.js", {
    detail: `v${version}`,
    problem: `Versao muito antiga. O firebase-admin requer Node.js ${MIN_NODE_MAJOR} ou superior.`,
    fix: [
      `1. Instale o Node.js ${MIN_NODE_MAJOR}+ em https://nodejs.org/`,
      "2. Verifique com: node -v",
    ],
  });
}

// Retorna { res, admin } — admin = modulo carregado (ou null se faltando).
function checkDependencies() {
  try {
    const admin = require("firebase-admin");
    let version = "";
    try {
      version = require("firebase-admin/package.json").version;
    } catch {
      // versao e so informativo; segue sem ela
    }
    return {
      admin,
      res: result("ok", "Dependencias instaladas", {
        detail: version ? `firebase-admin ${version}` : "firebase-admin",
      }),
    };
  } catch {
    return {
      admin: null,
      res: result("fail", "Dependencias instaladas", {
        problem: "O pacote firebase-admin nao foi encontrado (node_modules ausente?).",
        fix: ["1. Rode na raiz do projeto: npm install"],
      }),
    };
  }
}

function checkKeyExists() {
  if (fs.existsSync(KEY_PATH)) {
    return result("ok", "Chave de conta de servico encontrada", {
      detail: "serviceAccount.json",
    });
  }

  return result("fail", "Chave de conta de servico encontrada", {
    problem: "Arquivo serviceAccount.json nao existe na raiz do projeto.",
    fix: [
      "1. Acesse https://console.firebase.google.com/ e abra seu projeto",
      "2. Configuracoes do projeto -> aba 'Contas de servico'",
      "3. Clique em 'Gerar nova chave privada' e baixe o .json",
      `4. Renomeie para 'serviceAccount.json' e coloque em: ${ROOT}`,
    ],
  });
}

// Retorna { res, key } — key = objeto parseado e validado (ou null).
function checkKeyValid() {
  let raw;
  try {
    raw = fs.readFileSync(KEY_PATH, "utf8");
  } catch (err) {
    return {
      key: null,
      res: result("fail", "Chave valida", {
        problem: `Nao foi possivel ler o arquivo: ${err.message}`,
        fix: ["1. Verifique as permissoes do arquivo serviceAccount.json"],
      }),
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      key: null,
      res: result("fail", "Chave valida", {
        problem: "O serviceAccount.json nao e um JSON valido (arquivo corrompido ou incompleto).",
        fix: [
          "1. Gere uma nova chave privada no Console do Firebase",
          "2. Substitua o serviceAccount.json pelo arquivo recem-baixado",
        ],
      }),
    };
  }

  const required = ["type", "project_id", "private_key", "client_email"];
  const missing = required.filter((f) => !parsed[f]);

  if (missing.length) {
    return {
      key: null,
      res: result("fail", "Chave valida", {
        problem: `Campos obrigatorios ausentes na chave: ${missing.join(", ")}.`,
        fix: [
          "1. Confirme que baixou uma chave de 'Conta de servico' (e nao a config do app web)",
          "2. Gere uma nova chave privada e substitua o serviceAccount.json",
        ],
      }),
    };
  }

  if (parsed.type !== "service_account") {
    return {
      key: null,
      res: result("fail", "Chave valida", {
        problem: `O campo 'type' e '${parsed.type}', mas o esperado e 'service_account'.`,
        fix: [
          "1. Voce provavelmente baixou o arquivo errado (ex: config do app web)",
          "2. Baixe a chave em Configuracoes do projeto -> Contas de servico",
        ],
      }),
    };
  }

  if (!String(parsed.private_key).includes("BEGIN PRIVATE KEY")) {
    return {
      key: null,
      res: result("fail", "Chave valida", {
        problem: "O campo 'private_key' parece invalido (sem cabecalho PEM).",
        fix: ["1. Gere uma nova chave privada e substitua o serviceAccount.json"],
      }),
    };
  }

  return {
    key: parsed,
    res: result("ok", "Chave valida", { detail: `projeto: ${parsed.project_id}` }),
  };
}

// Inicializa o Admin SDK e tenta acessar o Firestore de verdade.
// Retorna { res, db } — db = instancia do Firestore (ou null se falhou).
async function checkFirestore(admin, key, databaseId) {
  try {
    // guard: evita "default app already exists" se ja foi inicializado antes
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(key) });
    }
  } catch (err) {
    return {
      db: null,
      res: result("fail", "Conexao com o Firestore", {
        problem: `Falha ao inicializar o Firebase Admin: ${err.message}`,
        fix: ["1. Gere uma nova chave privada e substitua o serviceAccount.json"],
      }),
    };
  }

  let db;
  try {
    db =
      databaseId === "(default)"
        ? admin.firestore()
        : require("firebase-admin/firestore").getFirestore(admin.app(), databaseId);
  } catch (err) {
    return {
      db: null,
      res: result("fail", "Conexao com o Firestore", {
        problem: `Falha ao obter o banco '${databaseId}': ${err.message}`,
        fix: [
          `1. Confira o valor de ${DB_ENV_VAR} e se esse banco existe no projeto`,
        ],
      }),
    };
  }

  const started = Date.now();

  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("TIMEOUT")), CONNECT_TIMEOUT_MS)
  );

  try {
    const collections = await Promise.race([db.listCollections(), timeout]);
    const ms = Date.now() - started;
    return {
      db,
      res: result("ok", "Conexao com o Firestore", {
        detail: `banco ${databaseId}, ${collections.length} colecao(oes) na raiz, ${ms}ms`,
      }),
    };
  } catch (err) {
    return {
      db: null,
      res: result("fail", "Conexao com o Firestore", {
        problem: firestoreProblem(err),
        fix: firestoreFix(err),
      }),
    };
  }
}

function firestoreProblem(err) {
  const msg = String(err.message || err);

  if (msg.includes("TIMEOUT")) {
    return `Sem resposta apos ${CONNECT_TIMEOUT_MS / 1000}s (rede/firewall ou projeto incorreto).`;
  }
  if (err.code === 7 || msg.includes("PERMISSION_DENIED")) {
    return "Permissao negada. A API do Firestore pode estar desativada ou a conta sem acesso.";
  }
  if (err.code === 5 || msg.includes("NOT_FOUND")) {
    return "Banco do Firestore nao encontrado para este projeto.";
  }
  if (msg.includes("invalid_grant") || msg.includes("default credentials")) {
    return "Credenciais rejeitadas pelo Google (chave invalida ou revogada).";
  }
  if (msg.includes("ENOTFOUND") || msg.includes("ETIMEDOUT") || msg.includes("EAI_AGAIN")) {
    return "Falha de rede ao contatar o Google (sem internet ou bloqueio de firewall/proxy).";
  }
  return `Erro ao acessar o Firestore: ${msg}`;
}

function firestoreFix(err) {
  const msg = String(err.message || err);

  if (err.code === 7 || msg.includes("PERMISSION_DENIED")) {
    return [
      "1. Ative a 'Cloud Firestore API' em https://console.cloud.google.com/apis/library/firestore.googleapis.com",
      "2. Confirme que o Firestore foi criado no Console do Firebase (Build -> Firestore Database)",
      "3. Verifique se a conta de servico tem o papel de acesso ao Firestore (ex: Editor/Cloud Datastore User)",
    ];
  }
  if (err.code === 5 || msg.includes("NOT_FOUND")) {
    return [
      "1. No Console do Firebase, va em Build -> Firestore Database -> 'Criar banco de dados'",
      "2. Confirme que o project_id da chave corresponde ao projeto certo",
    ];
  }
  if (msg.includes("invalid_grant") || msg.includes("default credentials")) {
    return ["1. Gere uma nova chave privada no Console do Firebase e substitua o serviceAccount.json"];
  }
  if (msg.includes("ENOTFOUND") || msg.includes("ETIMEDOUT") || msg.includes("EAI_AGAIN") || msg.includes("TIMEOUT")) {
    return [
      "1. Verifique sua conexao com a internet",
      "2. Se estiver atras de proxy/firewall corporativo, libere acesso ao *.googleapis.com",
    ];
  }
  return ["1. Revise a mensagem de erro acima e confirme projeto/chave/Firestore habilitado"];
}

// Verifica se as pastas de trabalho existem e se da para escrever nelas.
function checkFolders() {
  const dirs = ["export", "backups"];
  const issues = [];

  for (const d of dirs) {
    const full = path.join(ROOT, d);
    try {
      if (!fs.existsSync(full)) {
        // nao e erro: os scripts criam quando precisam. So testamos escrita.
        fs.mkdirSync(full, { recursive: true });
      }
      fs.accessSync(full, fs.constants.W_OK);
    } catch (err) {
      issues.push(`${d}/ (${err.message})`);
    }
  }

  if (issues.length === 0) {
    return result("ok", "Pastas de trabalho", { detail: "export/, backups/" });
  }

  return result("warn", "Pastas de trabalho", {
    problem: `Sem permissao de escrita em: ${issues.join(", ")}.`,
    fix: ["1. Ajuste as permissoes das pastas ou rode o projeto em um diretorio com acesso de escrita"],
  });
}

// ─── Orquestracao ────────────────────────────────────────────────────────────

// Roda todos os testes em ordem (alguns dependem dos anteriores).
// Retorna { results, admin, db }.
async function runChecks() {
  const results = [];

  results.push(checkNode());

  const deps = checkDependencies();
  const admin = deps.admin;
  results.push(deps.res);

  const keyExists = checkKeyExists();
  results.push(keyExists);

  let key = null;
  if (keyExists.status === "ok") {
    const valid = checkKeyValid();
    key = valid.key;
    results.push(valid.res);
  } else {
    results.push(
      result("skip", "Chave valida", { detail: "pulado: chave nao encontrada" })
    );
  }

  const databaseId = resolveDatabaseId();
  const projectId = key ? key.project_id : null;

  let db = null;
  if (admin && key) {
    const conn = await checkFirestore(admin, key, databaseId);
    db = conn.db;
    results.push(conn.res);
  } else {
    const reason = !admin ? "dependencias ausentes" : "chave invalida";
    results.push(
      result("skip", "Conexao com o Firestore", { detail: `pulado: ${reason}` })
    );
  }

  results.push(checkFolders());

  return { results, admin, db, projectId, databaseId };
}

function summarize(results) {
  return {
    fails: results.filter((r) => r.status === "fail").length,
    warns: results.filter((r) => r.status === "warn").length,
    skips: results.filter((r) => r.status === "skip").length,
  };
}

// Itens que IMPEDEM o uso (fail = quebrou; skip = nao deu para verificar).
function blockingCount(results) {
  return results.filter((r) => r.status === "fail" || r.status === "skip").length;
}

// ─── Portao (preflight) para export/import/delete ────────────────────────────

// Roda os testes silenciosamente. Se tudo bate, retorna { admin, db } prontos
// para uso. Se algo impede, imprime o diagnostico e ENCERRA o processo.
async function preflight() {
  process.stdout.write(c.gray("Verificando ambiente...") + "\r");
  const { results, admin, db, projectId, databaseId } = await runChecks();
  process.stdout.write("\x1b[K"); // limpa o "Verificando ambiente..."

  if (blockingCount(results) > 0) {
    console.log(`\n${c.bold}Firestore Control${c.reset} ${c.gray("· verificacao de ambiente")}`);
    console.log(c.red("\nNao e possivel continuar: o ambiente nao passou na verificacao.\n"));
    results.forEach(printResult);
    console.log(
      `\nCorrija os itens marcados com ${c.red("✗")} e rode de novo. ` +
        `Diagnostico completo: ${c.bold}npm run doctor${c.reset}\n`
    );
    process.exit(1);
  }

  return { admin, db, projectId, databaseId };
}

// ─── Relatorio completo (npm run doctor) ─────────────────────────────────────

async function report() {
  cls();
  console.log(`\n${c.bold}Firestore Control Doctor${c.reset}`);
  console.log(c.gray("Verificando se tudo esta pronto para rodar...\n"));

  process.stdout.write(c.gray("verificando conexao com o Firestore...") + "\r");
  const { results } = await runChecks();
  process.stdout.write("\x1b[K");

  results.forEach(printResult);

  const { fails, warns, skips } = summarize(results);

  console.log("");
  if (fails === 0 && skips === 0) {
    console.log(
      `${c.green("• Tudo pronto!")} Voce pode rodar: ` +
        `${c.bold}npm run export${c.reset} / ${c.bold}import${c.reset} / ${c.bold}delete${c.reset}`
    );
    if (warns > 0) {
      console.log(c.yellow(`  (${warns} aviso(s) acima — nao impedem o uso)`));
    }
  } else {
    const parts = [];
    if (fails) parts.push(c.red(`${fails} falha(s)`));
    if (skips) parts.push(c.gray(`${skips} pulado(s)`));
    if (warns) parts.push(c.yellow(`${warns} aviso(s)`));
    console.log(
      `• ${parts.join(", ")}. Corrija os itens marcados com ${c.red("✗")} e rode ` +
        `${c.bold}npm run doctor${c.reset} novamente.`
    );
  }
  console.log("");

  // admin mantem conexoes abertas; encerramos explicitamente como os outros scripts.
  process.exit(fails > 0 ? 1 : 0);
}

module.exports = { preflight, runChecks, report };

// Rodado direto (node doctor.js / npm run doctor) -> relatorio completo.
if (require.main === module) {
  report().catch((err) => {
    console.error(c.red("\nErro inesperado no doctor:"), err);
    process.exit(1);
  });
}
