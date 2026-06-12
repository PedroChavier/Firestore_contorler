// terminal.js — rede de seguranca para o terminal.
//
// Os prompts entram em raw mode (process.stdin.setRawMode(true)). Se um erro
// inesperado for lancado no meio de um prompt, o terminal ficaria sem echo
// (digitacao invisivel, Ctrl+C estranho). installTerminalGuard() registra, uma
// unica vez, handlers que restauram o terminal em qualquer caminho de saida.
//
// Observacao: dentro de um prompt em raw mode, o Ctrl+C chega como keypress
// (tratado pelo proprio prompt), entao o handler de SIGINT abaixo so dispara
// fora dos prompts (ex.: durante a fase de execucao) — exatamente quando
// queremos um encerramento limpo.

function installTerminalGuard() {
  const restore = () => {
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {
      // terminal ja fechado/indisponivel — nada a fazer
    }
  };

  process.on("exit", restore);

  process.on("SIGINT", () => {
    restore();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    restore();
    process.exit(143);
  });

  process.on("uncaughtException", (err) => {
    restore();
    console.error(err);
    process.exit(1);
  });
  process.on("unhandledRejection", (err) => {
    restore();
    console.error(err);
    process.exit(1);
  });
}

module.exports = { installTerminalGuard };
