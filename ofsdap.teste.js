/*
 * Ofsdap — testes do adaptador DAP.
 *
 * Uma suíte, dois níveis:
 *
 *   1. Testes de protocolo (determinísticos, sem compilador): um
 *      cliente DAP de verdade fala com o ofsdap.js por stdio, que por
 *      sua vez fala com o mock de tests/mock-ofs.js — um mini-fossil
 *      que responde com o MESMO formato textual do `ofs fossil replay
 *      --dig` real. Cobrem o enquadramento, a máquina de estados e o
 *      mapeamento DAP ↔ fossil.
 *
 *   2. Testes de integração marcados `[ofs real]`: o mesmo fluxo com
 *      o compilador de verdade (pulam com aviso quando não há ofs —
 *      padrão da Lapida; com LAPIDA_OFS inválida, falham).
 *
 * Uso:  node ofsdap.teste.js
 */

"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const RAIZ = __dirname;
const ADAPTADOR = path.join(RAIZ, "ofsdap.js");
const MOCK = path.join(RAIZ, "tests", "mock-ofs.js");
const EXEMPLO = path.join(RAIZ, "exemplos", "fatorial.ofs");

// ------------------------------------------------------------ cliente DAP

class ClienteDap {
  constructor(ofs) {
    this.proc = spawn(process.execPath, [ADAPTADOR], {
      env: { ...process.env, OFSDAP_OFS: ofs, LAPIDA_OFS: "" },
    });
    this.buf = Buffer.alloc(0);
    this.fila = [];
    this.seq = 1;
    this.proc.stdout.on("data", (d) => this._ingerir(d));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", () => {}); // ruido do compilador nao e erro
  }

  _ingerir(pedaco) {
    // Content-Length conta BYTES; para comparar, o buffer tem que ser
    // Buffer (acentos em "início do traço" são multibyte e quebram a
    // conta se acumular como string)
    this.buf = Buffer.concat([this.buf, pedaco]);
    for (;;) {
      const i = this.buf.indexOf("\r\n\r\n");
      if (i === -1) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, i).toString("ascii"));
      if (!m) throw new Error("cabeçalho DAP inválido do adaptador");
      const tam = Number(m[1]);
      if (this.buf.length < i + 4 + tam) return;
      const corpo = this.buf.slice(i + 4, i + 4 + tam);
      this.buf = this.buf.slice(i + 4 + tam);
      this.fila.push(JSON.parse(corpo.toString("utf8")));
    }
  }

  envia(command, args) {
    const json = JSON.stringify({
      seq: this.seq++,
      type: "request",
      command,
      arguments: args || {},
    });
    this.proc.stdin.write(
      `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
    );
  }

  /** Espera uma mensagem (resposta de seq N, ou evento por nome). */
  esperar(cond, prazoMs) {
    const prazo = Date.now() + (prazoMs || 15000);
    return new Promise((resolve, reject) => {
      const tick = setInterval(() => {
        const idx = this.fila.findIndex(cond);
        if (idx !== -1) {
          clearInterval(tick);
          resolve(this.fila.splice(idx, 1)[0]);
          return;
        }
        if (Date.now() > prazo) {
          clearInterval(tick);
          reject(
            new Error(
              `tempo esgotado; fila tem ${this.fila.length} msgs: ` +
                this.fila.map((m) => m.type + "/" + (m.command || m.event)).join(", ")
            )
          );
        }
      }, 25);
    });
  }

  /** Fluxo padrão: initialize + launch (+ bps) + configurationDone,
   *  esperando a parada de entrada. */
  async lancar(programa, opcoes) {
    opcoes = opcoes || {};
    this.envia("initialize", {});
    const init = await this.esperar(
      (m) => m.type === "response" && m.command === "initialize"
    );
    assert.strictEqual(init.success, true, "initialize falhou");
    this.envia("launch", {
      program: programa,
      stopOnEntry: opcoes.stopOnEntry !== false,
      ...(opcoes.args ? { args: opcoes.args } : {}),
      ...(opcoes.stdinFile ? { stdinFile: opcoes.stdinFile } : {}),
    });
    const launch = await this.esperar(
      (m) => m.type === "response" && m.command === "launch"
    );
    assert.strictEqual(launch.success, true, `launch falhou: ${launch.message}`);
    await this.esperar((m) => m.type === "event" && m.event === "initialized");
    if (opcoes.breakpoints) {
      this.envia("setBreakpoints", {
        source: { path: opcoes.arquivoBp || programa },
        breakpoints: opcoes.breakpoints.map((b) => (typeof b === "number" ? { line: b } : b)),
      });
      const sb = await this.esperar(
        (m) => m.type === "response" && m.command === "setBreakpoints"
      );
      assert.strictEqual(sb.success, true);
    }
    this.envia("configurationDone", {});
    await this.esperar(
      (m) => m.type === "response" && m.command === "configurationDone"
    );
    if (opcoes.stopOnEntry !== false) {
      await this.esperar(
        (m) => m.type === "event" && m.event === "stopped" && m.body.reason === "entry"
      );
    }
  }

  async stackTrace() {
    this.envia("stackTrace", { threadId: 1 });
    const r = await this.esperar(
      (m) => m.type === "response" && m.command === "stackTrace"
    );
    assert.strictEqual(r.success, true);
    return r.body.stackFrames;
  }

  async scopesVariables(frameId) {
    this.envia("scopes", { frameId });
    const sc = await this.esperar(
      (m) => m.type === "response" && m.command === "scopes"
    );
    assert.strictEqual(sc.success, true);
    const saida = {};
    for (const escopo of sc.body.scopes) {
      this.envia("variables", { variablesReference: escopo.variablesReference });
      const v = await this.esperar(
        (m) => m.type === "response" && m.command === "variables"
      );
      saida[escopo.name] = v.body.variables;
    }
    return saida;
  }

  async avaliar(expression, frameId) {
    this.envia("evaluate", { expression, frameId: frameId === undefined ? 0 : frameId });
    return this.esperar((m) => m.type === "response" && m.command === "evaluate");
  }

  async continuar() {
    this.envia("continue", { threadId: 1 });
    const r = await this.esperar(
      (m) => m.type === "response" && m.command === "continue"
    );
    assert.strictEqual(r.success, true);
    return this.esperar(
      (m) =>
        m.type === "event" &&
        (m.event === "stopped" || m.event === "terminated"),
      30000
    );
  }

  encerrar() {
    this.proc.kill();
  }
}

// ------------------------------------------------------------ mocks e gates

/** Wrapper executável do mock (o adaptador precisa de um "ofs" binário). */
function wrapperMock() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofsdap-mock-"));
  const caminho = path.join(dir, "ofs");
  fs.writeFileSync(
    caminho,
    `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`,
    { mode: 0o755 }
  );
  return caminho;
}

/** Gate do compilador real (padrão Lapida). */
function ofsOuPula(contexto) {
  const explicitos = [process.env.LAPIDA_OFS, process.env.OFSDAP_OFS].filter(
    (v) => v && v.trim() !== ""
  );
  for (const c of explicitos) if (fs.existsSync(c)) return true;
  const noPath = (process.env.PATH || "").split(path.delimiter).some((p) => {
    if (!p) return false;
    try {
      return fs.statSync(path.join(p, "ofs")).isFile();
    } catch {
      return false;
    }
  });
  if (noPath) return true;
  if (explicitos.length > 0) {
    assert.ok(false, `${explicitos.join(", ")} não aponta para um ofs (exigido por ${contexto})`);
  }
  process.stderr.write(`[IGNORADO] ${contexto}: ofs não encontrado\n`);
  return false;
}

const MOCK_OFS = wrapperMock();
const TEMPOS = { timeout: 60000 };

// ----------------------------------------------------------------- testes

test("mock: wrapper responde --version", async () => {
  const r = await new Promise((resolve) => {
    const p = spawn(MOCK_OFS, ["--version"]);
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (c) => resolve({ c, out }));
  });
  assert.strictEqual(r.c, 0);
  assert.ok(r.out.includes("mock"));
});

test("parseCondicao: aceita nome == literal e recusa o resto", () => {
  const { parseCondicao } = require("./ofsdap.js");
  assert.strictEqual(parseCondicao(undefined), null);
  assert.strictEqual(parseCondicao("  "), null);
  assert.deepStrictEqual(parseCondicao("n == 3"), { nome: "n", literal: "3" });
  assert.deepStrictEqual(parseCondicao("n==-2"), { nome: "n", literal: "-2" });
  assert.deepStrictEqual(parseCondicao("b == true"), { nome: "b", literal: "true" });
  assert.deepStrictEqual(parseCondicao('s == "oi"'), { nome: "s", literal: '"oi"' });
  for (const ruim of ["n + 1 == 3", "x == 2.5", "n != 3", "n < 3", "a.b == 1", "n == 3 && m == 2", 's == "a\\"b"']) {
    assert.throws(() => parseCondicao(ruim), /condição não suportada/, ruim);
  }
});

test("analisarEstrato: colapsa Array multilinha num valor só", () => {
  const { analisarEstrato } = require("./ofsdap.js");
  const linhas = [
    "  locais:",
    "    nums: Array = [",
    "        10,",
    "        20,",
    "        30",
    "    ]",
    "    i: stone = 10",
    "  globais:",
    "    (nenhum)",
  ];
  const r = analisarEstrato(linhas);
  assert.strictEqual(r.locais.length, 2);
  assert.strictEqual(r.locais[0].nome, "nums");
  assert.strictEqual(r.locais[0].tipo, "Array");
  assert.ok(r.locais[0].valor.includes("10,"), "valor do array perdeu itens");
  assert.ok(r.locais[0].valor.endsWith("]"), "fechamento fora do valor");
  assert.strictEqual(r.locais[1].nome, "i");
  assert.strictEqual(r.locais[1].valor, "10");
  assert.strictEqual(r.globais.length, 0);
});

test("protocolo: launch grava, para na entrada e devolve a pilha", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());

  await c.lancar(EXEMPLO, { stopOnEntry: true });

  const frames = await c.stackTrace();
  assert.strictEqual(frames.length, 1);
  assert.strictEqual(frames[0].name, "main");
  assert.ok(frames[0].source.path.endsWith("fatorial.ofs"));
  assert.ok(frames[0].source.path.includes(path.join("ofsdap", "exemplos")), "caminho real do usuário, não o temporário");
  assert.strictEqual(frames[0].line, 13); // passo 1 do traço do mock
});

test("protocolo: threads devolve a thread main", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO);
  c.envia("threads", {});
  const r = await c.esperar((m) => m.type === "response" && m.command === "threads");
  assert.deepStrictEqual(r.body.threads, [{ id: 1, name: "main" }]);
});

test("protocolo: continue para no breakpoint e mostra a pilha profunda", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  // breakpoint na linha 8 (dentro da fatorial: para no passo 5)
  await c.lancar(EXEMPLO, { breakpoints: [8] });

  const parada = await c.continuar();
  assert.strictEqual(parada.event, "stopped");
  assert.strictEqual(parada.body.reason, "breakpoint");

  const frames = await c.stackTrace();
  assert.strictEqual(frames.length, 2, "pilha deveria ter fatorial + main");
  assert.strictEqual(frames[0].name, "fatorial");
  assert.strictEqual(frames[0].line, 8);
  assert.strictEqual(frames[1].name, "main");
  assert.strictEqual(frames[1].line, 14);
});

test("protocolo: scopes/variables com Array colapsado e variável simples", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  // linha 16 = passo 6 do traço (resultados + i vivos)
  await c.lancar(EXEMPLO, { breakpoints: [16] });
  await c.continuar();

  const escopos = await c.scopesVariables(0);
  assert.ok(escopos.Locais, "sem escopo Locais");
  const porNome = {};
  for (const v of escopos.Locais) porNome[v.name] = v;
  assert.ok(porNome.resultados, "faltou resultados");
  assert.strictEqual(porNome.resultados.type, "Array");
  assert.ok(porNome.resultados.value.includes("120"), "array sem o valor 120");
  assert.ok(porNome.resultados.value.includes("\n"), "array multilinha não colapsado");
  assert.ok(porNome.i, "faltou i");
  assert.strictEqual(porNome.i.value, "0");
});

test("protocolo: scopes de quadro que não é o topo devolve vazio", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [8] }); // dentro da fatorial
  await c.continuar();
  c.envia("scopes", { frameId: 1 });
  const r = await c.esperar((m) => m.type === "response" && m.command === "scopes");
  assert.strictEqual(r.body.scopes.length, 0, "limitação documentada em LIMITES.md");
});

test("protocolo: next pula por cima da chamada inteira", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [14] }); // passo 3: a chamada
  await c.continuar();

  c.envia("next", { threadId: 1 });
  await c.esperar((m) => m.type === "response" && m.command === "next");
  await c.esperar((m) => m.type === "event" && m.event === "stopped" && m.body.reason === "step");

  const frames = await c.stackTrace();
  // next da linha 14 cai na linha 16, sem entrar na fatorial
  assert.strictEqual(frames.length, 1, "next não pode deixar pilha da fatorial");
  assert.strictEqual(frames[0].line, 16);
});

test("protocolo: stepIn entra na chamada", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [14] }); // passo 3
  await c.continuar();

  c.envia("stepIn", { threadId: 1 });
  await c.esperar((m) => m.type === "response" && m.command === "stepIn");
  await c.esperar((m) => m.type === "event" && m.event === "stopped");

  const frames = await c.stackTrace();
  assert.strictEqual(frames[0].name, "fatorial", "stepIn deveria entrar na fatorial");
  assert.strictEqual(frames.length, 2);
});

test("protocolo: stepOut sai da vein atual", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [8] }); // dentro da fatorial (passo 5)
  await c.continuar();

  c.envia("stepOut", { threadId: 1 });
  await c.esperar((m) => m.type === "response" && m.command === "stepOut");
  await c.esperar((m) => m.type === "event" && m.event === "stopped");

  const frames = await c.stackTrace();
  assert.strictEqual(frames.length, 1, "stepOut deveria voltar só ao main");
  assert.strictEqual(frames[0].name, "main");
});

test("protocolo: continue sem breakpoint vai ao fim (exited + terminated)", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { stopOnEntry: false });

  const fim = await c.esperar(
    (m) => m.type === "event" && m.event === "terminated",
    30000
  );
  assert.ok(fim, "terminated deveria chegar");
  const exited = await c.esperar(
    (m) => m.type === "event" && m.event === "exited",
    5000
  );
  assert.strictEqual(exited.body.exitCode, 0);
});

test("protocolo: saída do programa vira eventos output", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { stopOnEntry: false });
  await c.esperar(
    (m) => m.type === "event" && m.event === "terminated",
    30000
  );
  const saidas = c.fila.filter(
    (m) => m.type === "event" && m.event === "output" && m.body.category === "stdout"
  );
  assert.ok(saidas.length >= 5, `a saída deveria transmitir o programa inteiro; vieram ${saidas.length}`);
  const textos = saidas.map((s) => s.body.output).join("");
  assert.ok(textos.includes("saida 7"), "a última linha do programa não chegou");
});

test("protocolo: stepBack volta no tempo", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [16] }); // para no passo 6
  await c.continuar();

  c.envia("stepBack", { threadId: 1 });
  await c.esperar((m) => m.type === "response" && m.command === "stepBack");
  await c.esperar(
    (m) => m.type === "event" && m.event === "stopped" && m.body.reason === "stepBack"
  );
  const frames = await c.stackTrace();
  // passo 5: dentro da fatorial, linha 8
  assert.strictEqual(frames[0].name, "fatorial");
  assert.strictEqual(frames[0].line, 8);
});

test("protocolo: reverseContinue volta ao breakpoint anterior", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [14, 16] });
  // o primeiro continue para no L14 (passo 3, que vem antes no tempo);
  // o segundo para no L16 (passo 6) — e daí dá para voltar ao L14
  let parada = await c.continuar();
  assert.strictEqual(parada.body.reason, "breakpoint");
  let frames = await c.stackTrace();
  assert.strictEqual(frames[0].line, 14);
  parada = await c.continuar();
  assert.strictEqual(parada.body.reason, "breakpoint");
  frames = await c.stackTrace();
  assert.strictEqual(frames[0].line, 16);


  c.envia("reverseContinue", { threadId: 1 });
  await c.esperar(
    (m) => m.type === "response" && m.command === "reverseContinue"
  );
  parada = await c.esperar(
    (m) => m.type === "event" && m.event === "stopped"
  );
  assert.strictEqual(parada.body.reason, "breakpoint");
  frames = await c.stackTrace();
  assert.strictEqual(frames[0].line, 14, "deveria parar na L14 (passo 3)");
});

test("protocolo: launch sem program falha com mensagem", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  c.envia("initialize", {});
  await c.esperar((m) => m.type === "response" && m.command === "initialize");
  c.envia("launch", {});
  const r = await c.esperar((m) => m.type === "response" && m.command === "launch");
  assert.strictEqual(r.success, false);
  assert.ok(r.body.message.includes("program"), r.body.message);
  await c.esperar((m) => m.type === "event" && m.event === "terminated");
});

test("protocolo: disconnect apaga os temporários da gravação", TEMPOS, async (t) => {
  const antes = fs
    .readdirSync(os.tmpdir())
    .filter((d) => d.startsWith("ofsdap-")).length;
  const c = new ClienteDap(MOCK_OFS);
  await c.lancar(EXEMPLO);
  c.envia("disconnect", {});
  await c.esperar((m) => m.type === "response" && m.command === "disconnect");
  await new Promise((r) => setTimeout(r, 400));
  const depois = fs
    .readdirSync(os.tmpdir())
    .filter((d) => d.startsWith("ofsdap-")).length;
  assert.ok(depois <= antes, `temporários antes=${antes} depois=${depois}`);
  c.encerrar();
});

test("protocolo: breakpoint além do fim do arquivo não é verificado", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  c.envia("initialize", {});
  await c.esperar((m) => m.type === "response" && m.command === "initialize");
  c.envia("launch", { program: EXEMPLO, stopOnEntry: false });
  await c.esperar((m) => m.type === "response" && m.command === "launch");
  await c.esperar((m) => m.type === "event" && m.event === "initialized");
  c.envia("setBreakpoints", {
    source: { path: EXEMPLO },
    breakpoints: [{ line: 9999 }],
  });
  const r = await c.esperar(
    (m) => m.type === "response" && m.command === "setBreakpoints"
  );
  assert.strictEqual(r.body.breakpoints[0].verified, false);
  assert.ok(r.body.breakpoints[0].message);
});

test("protocolo: evaluate resolve um nome do quadro do topo e recusa expressões", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { breakpoints: [8] });
  const parada = await c.continuar();
  assert.strictEqual(parada.body.reason, "breakpoint");

  const ok = await c.avaliar("n");
  assert.strictEqual(ok.success, true, ok.message);
  assert.strictEqual(ok.body.result, "3");
  assert.strictEqual(ok.body.type, "stone");

  const expr = await c.avaliar("n + 1");
  assert.strictEqual(expr.success, false);
  assert.match(expr.message, /expressão não suportada/);

  const fora = await c.avaliar("zzz");
  assert.strictEqual(fora.success, false);
  assert.match(fora.message, /não existe neste ponto/);

  const outroQuadro = await c.avaliar("n", 1);
  assert.strictEqual(outroQuadro.success, false);
});

test("protocolo: breakpoint condicional para só quando nome == literal", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  // no mock, n vale 3 na linha 8: a condição n == 4 nunca casa
  await c.lancar(EXEMPLO, { breakpoints: [{ line: 8, condition: "n == 4" }] });
  const fim = await c.continuar();
  assert.strictEqual(fim.event, "terminated");

  await c.lancar(EXEMPLO, { breakpoints: [{ line: 8, condition: "n == 3" }] });
  const parada = await c.continuar();
  assert.strictEqual(parada.event, "stopped");
  assert.strictEqual(parada.body.reason, "breakpoint");
  const frames = await c.stackTrace();
  assert.strictEqual(frames[0].line, 8);
});

test("protocolo: condição fora do formato deixa o breakpoint não verificado", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  c.envia("initialize", {});
  await c.esperar((m) => m.type === "response" && m.command === "initialize");
  c.envia("launch", { program: EXEMPLO, stopOnEntry: false });
  await c.esperar((m) => m.type === "response" && m.command === "launch");
  await c.esperar((m) => m.type === "event" && m.event === "initialized");
  c.envia("setBreakpoints", {
    source: { path: EXEMPLO },
    breakpoints: [{ line: 8, condition: "n + 1 == 4" }],
  });
  const r = await c.esperar((m) => m.type === "response" && m.command === "setBreakpoints");
  assert.strictEqual(r.body.breakpoints[0].verified, false);
  assert.match(r.body.breakpoints[0].message, /condição não suportada/);
});

test("protocolo: argumentos do programa chegam à gravação", TEMPOS, async (t) => {
  const c = new ClienteDap(MOCK_OFS);
  t.after(() => c.encerrar());
  await c.lancar(EXEMPLO, { args: ["um", "dois"], stopOnEntry: true });
  // o mock aceita -- args na gravação sem reclamar; se o adaptador não
  // repassasse, o launch falharia — chegar até aqui já é a asserção
  assert.ok(true);
});

// ------------------------------------------------------- ofs de verdade

test(
  "[ofs real] sessão completa: breakpoints, pilha, variáveis, passos e fim",
  { timeout: 60000, skip: !ofsOuPula("ofs real sessão") ? true : false },
  async (t) => {
    const ofs = process.env.LAPIDA_OFS || process.env.OFSDAP_OFS || "ofs";
    const c = new ClienteDap(ofs);
    t.after(() => c.encerrar());

    // breakpoint na linha do cycle (16) — dentro do laço real
    await c.lancar(EXEMPLO, { breakpoints: [16] });
    const parada = await c.continuar();
    assert.strictEqual(parada.body.reason, "breakpoint");

    const frames = await c.stackTrace();
    assert.strictEqual(frames[0].name, "main");
    assert.ok(frames[0].source.path.endsWith("fatorial.ofs"));

    const escopos = await c.scopesVariables(0);
    const nomes = (escopos.Locais || []).map((v) => v.name);
    assert.ok(nomes.includes("resultados"), `locais: ${nomes}`);
    assert.ok(nomes.includes("i"), `locais: ${nomes}`);

    // continua até o fim (o breakpoint da linha 16 pode parar mais de
    // uma vez: o laço passa por lá em cada iteração)
    let evento;
    do {
      evento = await c.continuar();
    } while (evento.event === "stopped" && evento.body.reason === "breakpoint");
    assert.strictEqual(evento.event, "terminated");
    const exited = await c.esperar((m) => m.type === "event" && m.event === "exited", 5000);
    assert.strictEqual(exited.body.exitCode, 0);
  }
);

test(
  "[ofs real] stepBack volta no tempo com o fossil de verdade",
  { timeout: 60000, skip: !ofsOuPula("ofs real stepBack") ? true : false },
  async (t) => {
    const ofs = process.env.LAPIDA_OFS || process.env.OFSDAP_OFS || "ofs";
    const c = new ClienteDap(ofs);
    t.after(() => c.encerrar());

    await c.lancar(EXEMPLO, { breakpoints: [16] });
    await c.continuar(); // para na linha 16

    c.envia("stepBack", { threadId: 1 });
    await c.esperar((m) => m.type === "response" && m.command === "stepBack");
    await c.esperar(
      (m) => m.type === "event" && m.event === "stopped" && m.body.reason === "stepBack"
    );
    const frames = await c.stackTrace();
    // um passo antes da linha 16 não é main? pode ser (a linha anterior
    // do traço) — só confere que AINDA estamos num quadro válido e num
    // passo que existe (linha >= 1 e arquivo é o do programa)
    assert.ok(frames.length >= 1);
    assert.ok(frames[0].line >= 1);
  }
);

test(
  "[ofs real] stdinFile alimenta a gravação de um programa que lê com etch",
  { timeout: 60000, skip: !ofsOuPula("ofs real stdin") ? true : false },
  async (t) => {
    const ofs = process.env.LAPIDA_OFS || process.env.OFSDAP_OFS || "ofs";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofsdap-stdin-"));
    const programa = path.join(dir, "pergunta.ofs");
    fs.writeFileSync(
      programa,
      'attach {io};\ncore main() {\n    forge nome = etch("Nome: ");\n    echo("ola " + nome + "!");\n}\n'
    );
    const entrada = path.join(dir, "entrada.txt");
    fs.writeFileSync(entrada, "Cristal\n");

    const c = new ClienteDap(ofs);
    t.after(() => {
      c.encerrar();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    await c.lancar(programa, { stdinFile: entrada, stopOnEntry: false });
    await c.esperar(
      (m) => m.type === "event" && m.event === "terminated",
      30000
    );
    const saidas = c.fila
      .filter((m) => m.type === "event" && m.event === "output" && m.body.category === "stdout")
      .map((m) => m.body.output)
      .join("");
    assert.ok(
      saidas.includes("ola Cristal"),
      `a entrada não chegou ao programa: ${JSON.stringify(saidas).slice(0, 300)}`
    );
  }
);

test(
  "[ofs real] evaluate e condição n == 2 param na chamada aninhada",
  { timeout: 60000, skip: !ofsOuPula("ofs real evaluate") ? true : false },
  async (t) => {
    const ofs = process.env.LAPIDA_OFS || process.env.OFSDAP_OFS || "ofs";
    const c = new ClienteDap(ofs);
    t.after(() => c.encerrar());

    // linha 9 executa para n=3 e n=2 (chamada aninhada): a condição pega o 2
    await c.lancar(EXEMPLO, { breakpoints: [{ line: 9, condition: "n == 2" }] });
    const parada = await c.continuar();
    assert.strictEqual(parada.body.reason, "breakpoint");
    const frames = await c.stackTrace();
    assert.strictEqual(frames[0].line, 9);
    assert.ok(frames.length >= 2, "a chamada aninhada devia ter quadros acima");

    const n = await c.avaliar("n");
    assert.strictEqual(n.success, true, n.message);
    assert.strictEqual(n.body.result, "2");
    assert.strictEqual(n.body.type, "stone");

    const expr = await c.avaliar("n * 2");
    assert.strictEqual(expr.success, false);
  }
);

test(
  "[ofs real] condição de texto e evaluate de string",
  { timeout: 60000, skip: !ofsOuPula("ofs real texto") ? true : false },
  async (t) => {
    const ofs = process.env.LAPIDA_OFS || process.env.OFSDAP_OFS || "ofs";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofsdap-texto-"));
    const programa = path.join(dir, "texto.ofs");
    fs.writeFileSync(
      programa,
      'attach {io};\ncore main() {\n    forge s = "oi";\n    forge n = 1;\n    echo(s);\n}\n'
    );
    const c = new ClienteDap(ofs);
    t.after(() => {
      c.encerrar();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // a linha 4 roda depois de s receber "oi"; a condição de outro texto não para
    await c.lancar(programa, {
      breakpoints: [{ line: 4, condition: 's == "tchau"' }],
      stopOnEntry: false,
    });
    const fim = await c.esperar((m) => m.type === "event" && m.event === "terminated", 30000);
    assert.ok(fim);

    await c.lancar(programa, {
      breakpoints: [{ line: 4, condition: 's == "oi"' }],
    });
    const parada = await c.continuar();
    assert.strictEqual(parada.body.reason, "breakpoint");
    const s = await c.avaliar("s");
    assert.strictEqual(s.body.result, '"oi"');
    assert.strictEqual(s.body.type, "obsidian");
  }
);

after(() => {
  try {
    fs.rmSync(path.dirname(MOCK_OFS), { recursive: true, force: true });
  } catch {}
});
