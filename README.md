# Firestore Control

Ferramenta de linha de comando (CLI - Command Line Interface) para **exportar, importar e apagar** coleções do **Cloud Firestore** (Firebase) com uma interface interativa de terminal. Útil para fazer backups, migrar/popular dados entre ambientes e limpar bancos de teste de forma controlada.

Tudo roda a partir de **um único comando** (`npm start`): ao iniciar, você escolhe no menu para onde quer ir — **Exportar**, **Importar** ou **Apagar**. Toda a navegação é feita por teclado, com menus de seleção, barras de progresso e confirmações de segurança em ações destrutivas. (TUI - Terminal User Interface)

## Recursos

Um único arquivo (`firestore.js`) reúne as três ações, escolhidas no menu inicial:

- **Exportar** — lê o Firestore, deixa você escolher quais coleções exportar e salva um arquivo `.json` em `backups/`. Exporta recursivamente documentos **e subcoleções**.
- **Importar** — lê um `.json` da pasta `export/` e grava no Firestore, com vários **modos de importação** (ver abaixo). Faz backup automático opcional antes de gravar.
- **Apagar** — apaga coleções inteiras (documentos e subcoleções), com backup automático opcional e confirmação final digitando o **ID do projeto**.

## Pré-requisitos

- [Node.js](https://nodejs.org/) 18 ou superior (testado com a v24).
- Um projeto Firebase com Firestore habilitado.
- Uma **chave de conta de serviço** (Service Account) do Firebase.

## Passos iniciais

### 1. Clonar e instalar dependências

```bash
git clone <url-do-seu-repositorio>
cd firestore_control
npm install
```

Isso instala a única dependência do projeto: `firebase-admin`.

### 2. Obter a chave de conta de serviço

1. Acesse o [Console do Firebase](https://console.firebase.google.com/) e abra seu projeto.
2. Vá em **Configurações do projeto** ⚙️ → aba **Contas de serviço**.
3. Clique em **Gerar nova chave privada** e confirme. Um arquivo `.json` será baixado.
4. Renomeie esse arquivo para **`serviceAccount.json`** e coloque-o na **raiz do projeto** (mesma pasta dos scripts).

> ⚠️ **Importante:** `serviceAccount.json` dá acesso total ao seu Firestore. Ele já está listado no `.gitignore` e **nunca deve ser commitado** no GitHub.

### 3. Estrutura de pastas

```
firestore_control/
├── firestore.js         # comando único: menu → exportar / importar / apagar
├── doctor.js            # verificação de ambiente (estilo "flutter doctor")
├── firestoreSerde.js    # (interno) serialização fiel de tipos e subcoleções
├── terminal.js          # (interno) restaura o terminal em caso de erro
├── serviceAccount.json  # SUA chave (não versionada)
├── backups/             # backups gerados (export e backups automáticos)
└── export/              # coloque aqui os .json que deseja importar
```

As pastas `backups/` e `export/` já vêm no repositório (vazias) e seu conteúdo é ignorado pelo Git.

### 4. (Opcional) Escolher o banco de dados

Por padrão, os scripts usam o banco **`(default)`** do Firestore. Para mirar um
**named database**, defina a variável de ambiente `FIRESTORE_DATABASE_ID` antes de rodar:

```powershell
# PowerShell (Windows)
$env:FIRESTORE_DATABASE_ID = "meu-banco"; npm start
```

```bash
# bash (Linux/macOS)
FIRESTORE_DATABASE_ID=meu-banco npm start
```

O banco-alvo aparece no topo de toda tela e no `npm run doctor`.

## Como usar

O comando principal é **um só**: `npm start`. Ele abre o menu e você escolhe **Exportar**, **Importar** ou **Apagar** (`↑↓` navega, `Enter` confirma, `q` sai).

| Comando            | O que faz                                                    |
| ------------------ | ------------------------------------------------------------ |
| `npm start`        | Abre o menu e escolhe a ação (exportar / importar / apagar)  |
| `npm run doctor`   | Verifica se o ambiente está pronto                           |

> **Atalhos** (pulam o menu): `npm run export`, `npm run import` e `npm run delete` vão direto para a ação. Equivalem a `node firestore.js export|import|delete`.

### Verificar o ambiente (`npm run doctor`)

Antes do primeiro uso, rode o **doctor**. Ele checa, no estilo do `flutter doctor`, tudo que os scripts precisam — e, se algo falhar, mostra exatamente como corrigir:

- versão do Node.js;
- dependências instaladas (`firebase-admin`);
- se o `serviceAccount.json` existe;
- se a chave é um JSON válido e tem os campos obrigatórios;
- se o Firestore responde de verdade (conexão e credenciais);
- se as pastas de trabalho (`export/`, `backups/`) podem ser escritas.

```bash
npm run doctor
```

Exemplo de saída quando está tudo certo:

```
[✓] Node.js  (v24.11.0)
[✓] Dependencias instaladas  (firebase-admin 13.10.0)
[✓] Chave de conta de servico encontrada  (serviceAccount.json)
[✓] Chave valida  (projeto: meu-projeto)
[✓] Conexao com o Firestore  (banco (default), 4 colecao(oes) na raiz, 380ms)
[✓] Pastas de trabalho  (export/, backups/)

• Tudo pronto! Voce pode rodar: npm run export / import / delete
```

> 🔒 **Qualquer ação (exportar, importar, apagar) roda essa mesma verificação automaticamente antes de tocar no Firestore.** Se o ambiente não estiver 100%, o programa para na hora e mostra o diagnóstico — nada é lido nem escrito até tudo bater.

### Exportar

No menu inicial, escolha **Exportar** (ou rode direto `npm run export`).

1. O programa lista todas as coleções do banco.
2. Selecione as coleções desejadas (`↑↓` navega, `espaço` seleciona, `A` todas, `N` nenhuma, `Enter` confirma, `Tab` sai).
3. Informe um nome para o backup (ou deixe em branco para usar o nome padrão com data/hora).
4. O arquivo é salvo em `backups/<nome>.json`.

### Importar

No menu inicial, escolha **Importar** (ou rode direto `npm run import`).

1. **Coloque o arquivo `.json` que deseja importar dentro da pasta `export/`** (por exemplo, copie um backup de `backups/` para `export/`).
2. Escolha o arquivo na lista (se houver só um, ele é selecionado automaticamente).
3. Escolha o **modo de importação**:

Os modos estão agrupados por **escopo** — campo, documento/coleção e banco inteiro:

| Modo                       | Escopo  | Comportamento                                                                 |
| -------------------------- | ------- | ----------------------------------------------------------------------------- |
| **Merge**                  | campo   | Atualiza campos sem apagar o restante do documento.                           |
| **Atualizar campos**       | campo   | Só altera campos que **já existem** no documento (ignora campos novos do JSON). |
| **Inserir campos**         | campo   | Só adiciona campos que **não existem** no documento (não altera os atuais).   |
| **Sobrescrever documentos** | doc    | Cada doc listado fica idêntico ao JSON; docs **não** listados ficam intactos. ⚠️ |
| **Espelhar coleção**       | coleção | Deixa a coleção **idêntica ao JSON**: sobrescreve os listados e **apaga os que sobraram**. ⚠️ |
| **Recriar coleção**        | coleção | Apaga a coleção inteira e insere do zero. ⚠️                                  |
| **Restaurar banco**        | banco   | Apaga **todas** as coleções do banco e reimporta a partir do JSON. ⚠️         |

> 💡 **Sobrescrever × Espelhar × Recriar:** *Sobrescrever* mexe só nos docs do JSON (deixa os extras); *Espelhar* também apaga os docs que sobraram (por diff, sem recriar); *Recriar* apaga a coleção toda e insere do zero. Aperte **`h`** no menu para ver a tabela comparativa.

> Para **apenas esvaziar o banco** (apagar tudo sem reimportar), use a ação **Apagar** e selecione todas as coleções — veja abaixo.

4. Antes de gravar, a tela de confirmação mostra um **dry-run**: quantos documentos seriam criados, sobrescritos e apagados. Dar **Tab** ali volta sem gravar nada.
5. Para os modos destrutivos, há **backup automático** opcional (salvo em `backups/`) e uma confirmação final em que você digita o **ID do projeto** — isso evita rodar a ação no projeto errado.

> **Fidelidade de tipos:** os tipos especiais do Firestore — `Timestamp`, `GeoPoint`, `DocumentReference` e `Bytes` — são preservados na exportação e reconstruídos na importação. As **subcoleções** ficam aninhadas sob a chave reservada `__collections__`, o que evita confundir um campo do tipo "mapa de mapas" com uma subcoleção.

### Apagar

No menu inicial, escolha **Apagar** (ou rode direto `npm run delete`).

1. Selecione as coleções a apagar (tecla **`A`** = **todas** = esvaziar o banco inteiro).
2. Confirme a lista.
3. Escolha se deseja fazer **backup automático** antes de apagar (recomendado).
4. Digite o **ID do projeto** (mostrado no topo da tela) para concluir.

A exclusão é recursiva: remove documentos e subcoleções das coleções escolhidas.

## Avisos de segurança

- As ações de **delete**, **sobrescrever**, **espelhar**, **recriar** e **restaurar banco** são **irreversíveis**. Use os backups automáticos.
- Os scripts agem sobre o projeto apontado pelo `serviceAccount.json`. O **projeto e o banco-alvo aparecem no topo de toda tela**, e as ações destrutivas exigem que você **digite o ID do projeto** para confirmar — uma trava contra rodar no ambiente errado.
- O `.gitignore` já protege a chave (`serviceAccount.json` e variações `*firebase-adminsdk*.json`) e o conteúdo de `backups/`/`export/` (que são dumps reais do banco). **Nunca** force o commit desses arquivos.

## Licença

[ISC](LICENSE) — © 2026 Pedro Chavier.
