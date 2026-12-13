#!/usr/bin/env node
/*
 * Ofsdap — adaptador do Debug Adapter Protocol (DAP) para a linguagem
 * OFS (Obsidian Fault Script).
 *
 * Node puro, sem dependências, stdio para os dois lados:
 *
 *   editor (VS Code, Neovim) <-> DAP/stdio <-> Ofsdap <-> ofs fossil
 *
 * A depuração usa o gravador/replayer oficial do compilador: `launch`
 * grava a execução com `ofs fossil` numa pasta temporária e o resto
 * da sessão anda pela gravação com `ofs fossil replay --dig` — por
 * isso dá para VOLTAR NO TEMPO (stepBack / reverseContinue) e depurar
 * programas que já caíram.
 *
 * Mensagens DAP implementadas: initialize, launch, setBreakpoints,
 * configurationDone, threads, stackTrace, scopes, variables, continue,
 * next, stepIn, stepOut, disconnect — mais stepBack e
 * reverseContinue (voltar no tempo).
 *
 * Configuração de exemplo para VS Code e Neovim em configs/.
 *
 * O compilador é procurado em OFSDAP_OFS, depois LAPIDA_OFS e, por
 * fim, `ofs` no PATH (o Ofsdap não traz compilador).
 */

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

// ------------------------------------------------------------------ util

function acharOfs(args) {
  if (args && typeof args.ofsPath === "string" && args.ofsPath.trim() !== "") {
    if (fs.existsSync(args.ofsPath)) return args.ofsPath;
    throw new Error(`ofsPath=${args.ofsPath} não é um arquivo`);
  }
  for (const nome of ["OFSDAP_OFS", "LAPIDA_OFS"]) {
    const v = process.env[nome];
    if (v && v.trim() !== "" && fs.existsSync(v)) return v;
  }
  const pastas = (process.env.PATH || "").split(path.delimiter);
  for (const pasta of pastas) {
    if (!pasta) continue;
    try {
      if (fs.statSync(path.join(pasta, "ofs")).isFile()) return path.join(pasta, "ofs");
    } catch {
      // pasta do PATH sem `ofs` (ou inacessível) é normal: segue procurando
    }
  }
  throw new Error("compilador ofs não encontrado (defina OFSDAP_OFS ou LAPIDA_OFS)");
}

function logErro(...msgs) {
  process.stderr.write(msgs.join(" ") + "\n");
}

// -------------------------------------------------- protocolo DAP (stdio)

/** Envia uma mensagem DAP para o stdout (enquadramento Content-Length). */
function enviarMensagem(obj) {
  const json = JSON.stringify(obj);
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
}

let SEQ = 1;
function resposta(req, ok, body) {
  enviarMensagem({
    seq: SEQ++,
    type: "response",
    request_seq: req.seq,
    success: ok !== false,
    command: req.command,
    // DAP lê a mensagem de erro no topo da resposta (body.message segue por compatibilidade)
    ...(ok === false && body && body.message ? { message: body.message } : {}),
    ...(body === undefined ? {} : { body }),
  });
}

function evento(nome, body) {
  enviarMensagem({
    seq: SEQ++,
    type: "event",
    event: nome,
    ...(body === undefined ? {} : { body }),
  });
}

/** Lê mensagens DAP enquadradadas do stdin e entrega no callback. */
function lerMensagens(entrada, cb) {
  let buffer = Buffer.alloc(0);
  entrada.on("data", (pedaco) => {
    buffer = Buffer.concat([buffer, pedaco]);
    for (;;) {
      const fimCabecalho = buffer.indexOf("\r\n\r\n");
      if (fimCabecalho === -1) return;
      const cabecalho = buffer.slice(0, fimCabecalho).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(cabecalho);
      if (!m) {
        logErro("ofsdap: cabeçalho DAP inválido:", cabecalho);
        process.exit(1);
      }
      const tamanho = Number(m[1]);
      const inicioCorpo = fimCabecalho + 4;
      if (buffer.length < inicioCorpo + tamanho) return; // ainda incompleta
      const corpo = buffer.slice(inicioCorpo, inicioCorpo + tamanho);
      buffer = buffer.slice(inicioCorpo + tamanho);
      let msg;
      try {
        msg = JSON.parse(corpo.toString("utf8"));
      } catch {
        logErro("ofsdap: JSON DAP inválido");
        continue;
      }
      cb(msg);
    }
  });
  entrada.on("end", () => process.exit(0));
}

// ------------------------------------------------- driver do fossil --dig

const RE_PASSO = /^fossil: passo (\d+) \| (.+):(\d+) \| vein (.+)$/;
const RE_QUADRO = /^fossil: quadro (\d+) \| (.+):(\d+) \| vein (.+)$/;
const RE_LINHA_FONTE = /^ {2}(\d+) \| (.*)$/;
const RE_FIM = /^fossil: fim do programa \(passo (\d+), codigo (-?\d+)\)$/;
const RE_VARIAVEL = /^ {4}([^:]+): (.+?) = (.*)$/;
const PROMPT = "(fossil) ";
const RE_NOME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// condição de breakpoint: só `nome == literal` (inteiro, true/false ou "texto")
const RE_CONDICAO = /^([A-Za-z_][A-Za-z0-9_]*) *== *(-?\d+|true|false|"[^"\\]*")$/;

/** Condição de breakpoint -> {nome, literal}; null se não há condição. */
function parseCondicao(texto) {
  if (texto === undefined || texto === null || String(texto).trim() === "") return null;
  const m = RE_CONDICAO.exec(String(texto).trim());
  if (!m) {
    throw new Error(
      `condição não suportada: ${texto} (só 'nome == literal' com inteiro, true/false ou "texto"; ver LIMITES.md)`
    );
  }
  return { nome: m[1], literal: m[2] };
}

/*
 * Uma sessão de `ofs fossil replay --dig` controlada por comandos.
 *
 * Toda a saída é analisada linha a linha: os marcadores `fossil:` e
 * o texto da linha de fonte alimentam o estado (passo, arquivo, linha,
 * vein, pilha); as demais linhas são a SAÍDA DO PROGRAMA, entregue ao
 * consumidor no callback onSaida (o adaptador DAP transforma em
 * eventos "output").
 *
 * Um comando termina quando o prompt "(fossil) " aparece — ele não
 * vem com \n, então a detecção é no fim do buffer acumulado.
 */
class FossilDig {
  constructor(ofs, fossil, onSaida) {
    this.fim = null; // {passo, codigo} quando o programa acabou
    this.estado = { passo: 1, arquivo: "", linha: 1, vein: "", pilha: [] };
    this._pendentes = [];
    this._buffer = "";
    this._aberto = true;

    this.proc = spawn(ofs, ["fossil", "replay", "--dig", fossil], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (d) => this._ingerir(d, onSaida));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (d) => {
      if (onSaida) onSaida(d, "stderr");
    });
    this.proc.on("close", (code) => {
      this._aberto = false;
      this._resolverPendentes();
    });

    // o prompt de abertura (passo 1) precisa chegar antes de qualquer
    // comando: quem cria a sessão espera por esta promessa
    this.pronto = this._esperarPrompt();
  }

  _ingerir(texto, onSaida) {
    this._buffer += texto;
    let idx;
    while ((idx = this._buffer.indexOf("\n")) !== -1) {
      const linha = this._buffer.slice(0, idx);
      this._buffer = this._buffer.slice(idx + 1);
      this._analisarLinha(linha, onSaida);
    }
    this._resolverPendentes();
  }

  _analisarLinha(linha, onSaida) {
    // o prompt não vem com \n: quando o fossil imprime a resposta do
    // comando logo após o prompt, os dois aparecem na MESMA linha
    // ("(fossil)   locais:") — tira o prompt e processa o resto
    if (linha.startsWith(PROMPT)) linha = linha.slice(PROMPT.length);
    let m;
    if (linha === "") return;
    if ((m = RE_PASSO.exec(linha))) {
      this.estado = {
        passo: Number(m[1]),
        arquivo: m[2],
        linha: Number(m[3]),
        vein: m[4],
        pilha: [],
      };
      return;
    }
    if ((m = RE_QUADRO.exec(linha))) {
      this.estado.pilha.push({
        quadro: Number(m[1]),
        arquivo: m[2],
        linha: Number(m[3]),
        vein: m[4],
      });
      return;
    }
    if (RE_LINHA_FONTE.test(linha)) return; // contexto de fonte: já temos no estado
    if ((m = RE_FIM.exec(linha))) {
      this.fim = { passo: Number(m[1]), codigo: Number(m[2]) };
      return;
    }
    if (linha.startsWith("fossil:")) return; // avisos do próprio replay
    // resposta de comando coletada (estrato/ver) ou saída do programa
    if (this._coletor) {
      this._coletor(linha + "\n");
      return;
    }
    if (onSaida) onSaida(linha + "\n", "stdout");
  }

  /** Resolve promessas esperando o prompt quando o buffer termina nele. */
  _resolverPendentes() {
    if (!this._buffer.endsWith(PROMPT)) return;
    this._buffer = "";
    const pendentes = this._pendentes;
    this._pendentes = [];
    for (const resolver of pendentes) resolver();
  }

  _esperarPrompt() {
    return new Promise((resolve) => {
      if (this._buffer.endsWith(PROMPT) && this._buffer !== "") {
        this._buffer = "";
        resolve();
        return;
      }
      if (!this._aberto) {
        resolve();
        return;
      }
      // resolve na próxima chegada de prompt (o _ingerir chama)
      const resolver = () => {
        this._pendentes = this._pendentes.filter((r) => r !== resolver);
        resolve();
      };
      this._pendentes.push(resolver);
    });
  }

  /** Envia um comando e espera o prompt voltar. */
  async comando(txt) {
    if (!this._aberto) return;
    const pronto = this._esperarPrompt();
    this.proc.stdin.write(txt + "\n");
    await pronto;
  }

  async segue(n) {
    await this.comando(n === undefined ? "segue" : `segue ${n}`);
  }

  async cava(n) {
    // voltar no tempo invalida o "fim do programa" — dali para frente
    // a execução ainda não aconteceu (o replay real continua andando)
    this.fim = null;
    await this.comando(n === undefined ? "cava" : `cava ${n}`);
  }

  async ir(alvo) {
    // ir pode ir para trás (passo menor) — zera o fim; se o alvo for
    // além do fim, o próprio comando imprime a linha de fim de novo
    this.fim = null;
    await this.comando(`ir ${alvo}`);
  }

  async onde() {
    await this.comando("onde");
  }

  /** estrato: devolve {locais: [...], globais: [...]} com valores
   *  multilinha (Array, monolith) já colapsados num valor único. */
  async estrato() {
    const capturadas = [];
    // intercepta a saída desta janela: o estrato não é saída de
    // programa, é resposta de comando — engancha um coletor temporário
    const pronto = this._esperarPrompt();
    this._coletor = (t) => capturadas.push(t);
    this.proc.stdin.write("estrato\n");
    await pronto;
    this._coletor = null;
    return FossilDig.analisarEstrato(capturadas.join("").split("\n"));
  }

  static analisarEstrato(linhas) {
    const resultado = { locais: [], globais: [] };
    let secao = null;
    let atual = null;
    let alvo = null;
    for (const linha of linhas) {
      if (/^ {2}locais:$/.test(linha)) {
        secao = "locais";
        alvo = resultado.locais;
        atual = null;
        continue;
      }
      if (/^ {2}globais:$/.test(linha)) {
        secao = "globais";
        alvo = resultado.globais;
        atual = null;
        continue;
      }
      if (!secao || !alvo) continue;
      if (/^ {2}\(nenhum[ao]?\)$/.test(linha)) continue; // lista vazia
      const m = RE_VARIAVEL.exec(linha);
      if (m && !/^ {8}/.test(linha)) {
        // nova variável: nome, tipo, valor (valor pode continuar nas
        // linhas seguintes com 8 espaços, fechando com 4)
        atual = { nome: m[1], tipo: m[2], valor: m[3] };
        alvo.push(atual);
        continue;
      }
      // continuação do valor atual (itens de Array/monolith e o
      // fechamento em 4 espaços) — o DAP lê como um valor só
      if (atual) {
        atual.valor += "\n" + linha.replace(/^ {4}/, "  ");
      }
    }
    return resultado;
  }

  /** ver <nome>: {nome, tipo, valor} ou null se o nome não existe neste passo.
   *  Só leitura: não avança nem volta o replay. */
  async ver(nome) {
    const capturadas = [];
    const pronto = this._esperarPrompt();
    this._coletor = (t) => capturadas.push(t);
    this.proc.stdin.write(`ver ${nome}\n`);
    await pronto;
    this._coletor = null;
    const linhas = capturadas.join("").replace(/\n+$/, "").split("\n");
    // 1ª linha: "  nome: tipo = valor"; as seguintes são o valor multilinha
    // (Array), com a mesma indentação que o estrato usa
    const m = /^ *([^:]+): (.+?) = (.*)$/.exec(linhas[0]);
    if (!m) return null; // "'nome' nao existe neste ponto"
    const valor = [m[3], ...linhas.slice(1).map((l) => l.replace(/^ {4}/, "  "))].join("\n");
    return { nome: m[1], tipo: m[2], valor };
  }

  async sai() {
    if (!this._aberto) return;
    try {
      this.proc.stdin.write("sai\n");
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          this.proc.kill("SIGKILL");
          resolve();
        }, 2000);
        this.proc.on("close", () => {
          clearTimeout(t);
          resolve();
        });
      });
    } catch {
      // encerramento best-effort: se o processo já morreu, o estado abaixo basta
    }
    this._aberto = false;
  }

  matar() {
    if (this._aberto) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // kill em processo já encerrado: nada a fazer
      }
      this._aberto = false;
    }
  }
}

// -------------------------------------------------------- gravação (launch)

/*
 * Grava a execução com `ofs fossil arq.ofs -o <temporário>.fossil`.
 * O programa fica NO LUGAR DELE (os anexos `attach {F:…}` relativos
 * continuam resolvendo e os quadros da pilha apontam para o arquivo
 * do usuário); só a gravação `.fossil` nasce numa pasta temporária,
 * apagada no disconnect. O stdin da gravação é o arquivo `stdinFile`,
 * se dado; sem ele, fica fechado. A saída da gravação é descartada —
 * no replay a saída chega passo a passo como eventos DAP "output".
 */
function gravarExecucao(ofs, programa, args, stdinFile) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofsdap-"));
    const fossil = path.join(
      dir,
      path.basename(programa).replace(/\.ofs$/, ".fossil")
    );
    try {
      fs.accessSync(programa, fs.constants.R_OK);
    } catch (e) {
      fs.rmSync(dir, { recursive: true, force: true });
      reject(new Error(`não consegui ler o programa: ${programa}`));
      return;
    }

    const linhaComando = ["fossil", programa, "-o", fossil];
    if (args && args.length) linhaComando.push("--", ...args);

    const opts = {
      cwd: path.dirname(programa),
      stdio: ["ignore", "ignore", "pipe"],
    };
    let fdEntrada = null;
    if (stdinFile) {
      try {
        fdEntrada = fs.openSync(stdinFile, "r");
        opts.stdio[0] = fdEntrada;
      } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true });
        reject(new Error(`não consegui abrir stdinFile: ${stdinFile}`));
        return;
      }
    }

    // o filho já herdou o descritor no spawn; o pai não precisa mantê-lo
    let proc;
    try {
      proc = spawn(ofs, linhaComando, opts);
    } finally {
      if (fdEntrada !== null) fs.closeSync(fdEntrada);
    }
    let stderr = "";
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("error", (e) => {
      reject(new Error(`não consegui rodar ofs fossil: ${e.message}`));
    });
    proc.on("close", (code) => {
      if (!fs.existsSync(fossil)) {
        fs.rmSync(dir, { recursive: true, force: true });
        reject(
          new Error(
            `a gravação não foi criada (ofs saiu com código ${code}): ${stderr.trim()}`
          )
        );
        return;
      }
      resolve({ dir, fossil, codigo: code });
    });
  });
}

// ------------------------------------------------------------- sessão DAP

class Sessao {
  constructor() {
    this.dig = null;
    this.dirTemp = null;
    this.breakpoints = []; // {arquivo, linha} — arquivo = nome-base
    this.contadorRefs = 1;
    this.refs = new Map(); // variablesReference -> {tipo, dados}
    this.programa = null;
  }

  // ----------------------------------------------------------- launch

  async launch(args) {
    if (!args || typeof args.program !== "string" || args.program.trim() === "") {
      throw new Error("launch precisa de 'program' (caminho do .ofs)");
    }
    // reinicia se já havia sessão (DAP costuma disconnect antes,
    // mas ser tolerante não custa)
    await this.disconnect();

    const ofs = acharOfs(args);
    this.programa = path.resolve(args.cwd || process.cwd(), args.program);

    const gr = await gravarExecucao(
      ofs,
      this.programa,
      args.args || [],
      args.stdinFile || null
    );
    this.dirTemp = gr.dir;

    // um programa que leu entrada e terminou com código diferente de
    // zero ainda é depurável (o traço existe) — o código vai no fim
    this.dig = new FossilDig(ofs, gr.fossil, (texto, categoria) => {
      evento("output", { output: texto, category: categoria });
    });
    await this.dig.pronto;

    // a pilha inicial já saiu no passo 1: guarda para o stackTrace
    // antes que o editor pergunte
    await this.dig.comando("onde");

    this.devePararNaEntrada = args.stopOnEntry !== false;

    return { codigoGravacao: gr.codigo };
  }

  /** Depois de launch/configurationDone: para na entrada. */
  pararNaEntrada() {
    evento("stopped", { reason: "entry", threadId: 1 });
  }

  // ------------------------------------------------------ breakpoints

  setBreakpoints(args) {
    const arquivo = args.source && args.source.path ? args.source.path : "";
    const nomeBase = path.basename(arquivo || "");
    const linhasFonte = this._linhasDoArquivo(arquivo);
    // DAP: cada setBreakpoints substitui os pontos DESTE arquivo
    this.breakpoints = this.breakpoints.filter((bp) => bp.arquivo !== nomeBase);
    const breakpoints = [];
    for (const bp of args.breakpoints || []) {
      const linha = bp.line;
      if (!nomeBase) {
        breakpoints.push({ id: this._idBp(), verified: false, line: linha, message: "arquivo desconhecido" });
        continue;
      }
      if (linhasFonte !== null && linha > linhasFonte) {
        breakpoints.push({
          id: this._idBp(),
          verified: false,
          line: linha,
          message: "linha além do fim do arquivo",
        });
        continue;
      }
      let condicao;
      try {
        condicao = parseCondicao(bp.condition);
      } catch (e) {
        breakpoints.push({ id: this._idBp(), verified: false, line: linha, message: e.message });
        continue;
      }
      this.breakpoints.push({ arquivo: nomeBase, linha, condicao });
      breakpoints.push({ id: this._idBp(), verified: true, line: linha });
    }
    return { breakpoints };
  }

  _idBp() {
    return this.contadorRefs++;
  }

  _linhasDoArquivo(caminho) {
    if (!caminho) return null;
    try {
      return fs.readFileSync(caminho, "utf8").split("\n").length;
    } catch {
      // arquivo não existe aqui (ex.: stdlib): deixa o replay decidir
      return null;
    }
  }

  /** O passo atual casa com algum breakpoint? (nome-base + linha + condição) */
  async _bateBreakpoint() {
    if (!this.dig) return false;
    const nome = path.basename(this.dig.estado.arquivo);
    const linha = this.dig.estado.linha;
    for (const bp of this.breakpoints) {
      if (bp.arquivo !== nome || bp.linha !== linha) continue;
      if (!bp.condicao) return true;
      const v = await this.dig.ver(bp.condicao.nome);
      if (v !== null && v.valor === bp.condicao.literal) return true;
    }
    return false;
  }

  // ------------------------------------------------------------- passos

  /** Passo único genérico: um `segue 1`; devolve true se o programa
   *  acabou no caminho. */
  async _passoSimples() {
    await this.dig.segue(1);
    return this.dig.fim !== null;
  }

  async continue() {
    if (!this.dig) return;
    if (this.breakpoints.length === 0) {
      // sem breakpoints: direto ao fim. `segue <grande>` (e não `ir`)
      // porque o segue mostra a SAÍDA do programa conforme avança — o
      // `ir` só mostra o destino (verificado no compilador real)
      await this.dig.segue(1_000_000_000);
      this._terminar();
      return;
    }
    for (;;) {
      const acabou = await this._passoSimples();
      if (acabou) {
        this._terminar();
        return;
      }
      if (await this._bateBreakpoint()) {
        evento("stopped", { reason: "breakpoint", threadId: 1 });
        return;
      }
    }
  }

  async next() {
    if (!this.dig) return;
    const d0 = this.dig.estado.pilha.length;
    await this.dig.segue(1);
    while (this.dig.fim === null && this.dig.estado.pilha.length > d0) {
      await this.dig.segue(1);
    }
    this._pararOuTerminar();
  }

  async stepIn() {
    if (!this.dig) return;
    await this._passoSimples();
    this._pararOuTerminar();
  }

  async stepOut() {
    if (!this.dig) return;
    const d0 = this.dig.estado.pilha.length;
    await this.dig.segue(1);
    while (this.dig.fim === null && this.dig.estado.pilha.length >= d0) {
      await this.dig.segue(1);
    }
    this._pararOuTerminar();
  }

  async stepBack() {
    if (!this.dig) return;
    await this.dig.cava(1);
    evento("stopped", { reason: "stepBack", threadId: 1 });
  }

  async reverseContinue() {
    if (!this.dig) return;
    for (;;) {
      if (this.dig.estado.passo <= 1) {
        evento("stopped", { reason: "step", threadId: 1, description: "início do traço" });
        return;
      }
      await this.dig.cava(1);
      if (await this._bateBreakpoint()) {
        evento("stopped", { reason: "breakpoint", threadId: 1 });
        return;
      }
    }
  }

  _pararOuTerminar() {
    if (this.dig && this.dig.fim !== null) {
      this._terminar();
    } else {
      evento("stopped", { reason: "step", threadId: 1 });
    }
  }

  _terminar() {
    const codigo = this.dig && this.dig.fim ? this.dig.fim.codigo : 0;
    evento("exited", { exitCode: codigo });
    evento("terminated", {});
  }

  // ------------------------------------------------------------ consulta

  async stackTrace() {
    if (!this.dig) return { stackFrames: [], totalFrames: 0 };
    await this.dig.onde();
    const pilha = this.dig.estado.pilha;
    const quadros =
      pilha.length > 0
        ? pilha
        : [
            {
              quadro: 0,
              arquivo: this.dig.estado.arquivo,
              linha: this.dig.estado.linha,
              vein: this.dig.estado.vein,
            },
          ];
    const frames = quadros.map((q, i) => ({
      id: i,
      name: q.vein || "main",
      source: { name: path.basename(q.arquivo), path: q.arquivo },
      line: q.linha,
      column: 1,
    }));
    return { stackFrames: frames, totalFrames: frames.length };
  }

  async scopes(frameId) {
    if (!this.dig) return { scopes: [] };
    if (frameId !== 0) {
      // só o quadro do topo tem variáveis no fossil (ver LIMITES.md)
      return { scopes: [] };
    }
    const estrato = await this.dig.estrato();
    const refLocais = this.contadorRefs++;
    this.refs.set(refLocais, { tipo: "variaveis", dados: estrato.locais });
    const refGlobais = this.contadorRefs++;
    this.refs.set(refGlobais, { tipo: "variaveis", dados: estrato.globais });
    return {
      scopes: [
        { name: "Locais", variablesReference: refLocais, expensive: false },
        { name: "Globais", variablesReference: refGlobais, expensive: false },
      ],
    };
  }

  variables(ref) {
    const entrada = this.refs.get(ref);
    if (!entrada) return { variables: [] };
    return {
      variables: entrada.dados.map((v) => ({
        name: v.nome,
        value: v.valor,
        type: v.tipo,
        variablesReference: 0,
      })),
    };
  }

  /** evaluate: só o nome de uma variável do quadro do topo (ver LIMITES.md). */
  async avaliar(expressao, frameId) {
    if (!this.dig) throw new Error("não há sessão de depuração");
    const expr = String(expressao || "").trim();
    if (!RE_NOME.test(expr)) {
      throw new Error(`expressão não suportada: '${expr}' (só o nome de uma variável)`);
    }
    if (frameId !== undefined && frameId !== null && frameId !== 0) {
      throw new Error("só o quadro do topo tem variáveis");
    }
    const v = await this.dig.ver(expr);
    if (v === null) throw new Error(`'${expr}' não existe neste ponto`);
    return { result: v.valor, type: v.tipo, variablesReference: 0 };
  }

  threads() {
    return { threads: [{ id: 1, name: "main" }] };
  }

  // ---------------------------------------------------------- encerrar

  async disconnect() {
    if (this.dig) {
      await this.dig.sai();
      this.dig = null;
    }
    if (this.dirTemp) {
      try {
        fs.rmSync(this.dirTemp, { recursive: true, force: true });
      } catch (e) {
        logErro(`ofsdap: não consegui apagar temporário ${this.dirTemp}: ${e.message}`);
      }
      this.dirTemp = null;
    }
    this.breakpoints = [];
  }
}

// --------------------------------------------------------------- despacho

const sessao = new Sessao();

// shortcut: limpa só o temporário da sessão atual; gravação ainda em curso
// (dirTemp ainda null) ou SIGKILL deixam lixo em os.tmpdir()
function limparTemporario() {
  if (!sessao.dirTemp) return;
  try {
    fs.rmSync(sessao.dirTemp, { recursive: true, force: true });
  } catch (e) {
    logErro(`ofsdap: não consegui apagar temporário ${sessao.dirTemp}: ${e.message}`);
  }
}
process.on("exit", limparTemporario);
// sem handler, SIGTERM/SIGINT matam o processo sem disparar 'exit'
for (const sinal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sinal, () => process.exit(0));
}

async function tratar(req) {
  if (req.type !== "request") return;
  const args = req.arguments || {};
  try {
    switch (req.command) {
      case "initialize":
        resposta(req, true, {
          adapterID: "ofsdap",
          locale: "pt-br",
          capabilitiesSupported: false,
          supportsConfigurationDoneRequest: true,
          supportsStepBack: process.platform !== "win32",
          supportsRestartRequest: false,
          supportsTerminateRequest: false,
          supportsSetVariable: false,
          supportsEvaluate: true,
          supportsConditionalBreakpoints: true,
          supportTerminateDebuggee: true,
          exceptionBreakpointFilters: [],
        });
        break;

      case "launch": {
        await sessao.launch(args);
        resposta(req, true, {});
        // o evento sai DEPOIS da resposta (a spec permite antes,
        // mas todo cliente espera depois)
        evento("initialized");
        break;
      }

      case "setBreakpoints":
        resposta(req, true, sessao.setBreakpoints(args));
        break;

      case "configurationDone":
        resposta(req, true, {});
        // fluxo DAP: com a configuração pronta, o programa começa a
        // rodar — para na entrada (padrão) ou vai direto ao primeiro
        // breakpoint / ao fim
        if (sessao.dig && sessao.dig.fim === null) {
          if (sessao.devePararNaEntrada) {
            sessao.pararNaEntrada();
          } else {
            await sessao.continue();
          }
        }
        break;

      case "threads":
        resposta(req, true, sessao.threads());
        break;

      case "stackTrace":
        resposta(req, true, await sessao.stackTrace());
        break;

      case "scopes":
        resposta(req, true, await sessao.scopes(args.frameId));
        break;

      case "variables":
        resposta(req, true, sessao.variables(args.variablesReference));
        break;

      case "evaluate":
        resposta(req, true, await sessao.avaliar(args.expression, args.frameId));
        break;

      case "continue":
        resposta(req, true, { allThreadsContinued: true });
        await sessao.continue();
        break;

      case "next":
        resposta(req, true, {});
        await sessao.next();
        break;

      case "stepIn":
        resposta(req, true, {});
        await sessao.stepIn();
        break;

      case "stepOut":
        resposta(req, true, {});
        await sessao.stepOut();
        break;

      case "stepBack":
        resposta(req, true, {});
        await sessao.stepBack();
        break;

      case "reverseContinue":
        resposta(req, true, { allThreadsContinued: true });
        await sessao.reverseContinue();
        break;

      case "disconnect":
        resposta(req, true, {});
        await sessao.disconnect();
        break;

      default:
        resposta(req, false, { message: `comando DAP não suportado: ${req.command}` });
    }
  } catch (e) {
    resposta(req, false, { message: e.message });
    if (req.command === "launch") {
      evento("terminated", {});
    }
  }
}

// ------------------------------------------------------------- entrada cmd

if (require.main === module) {
  // pedidos andam em ordem (um evaluate não se mistura com um continue em
  // curso); o disconnect passa direto, para encerrar mesmo no meio de um
  let fila = Promise.resolve();
  lerMensagens(process.stdin, (msg) => {
    if (msg.type === "request" && msg.command === "disconnect") {
      tratar(msg);
      return;
    }
    fila = fila.then(() => tratar(msg));
  });
}

module.exports = {
  FossilDig,
  gravarExecucao,
  Sessao,
  parseCondicao,
  analisarEstrato: FossilDig.analisarEstrato,
  lerMensagens,
  enviarMensagem,
  acharOfs,
};
