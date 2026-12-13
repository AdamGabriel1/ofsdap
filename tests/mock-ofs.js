#!/usr/bin/env node
/*
 * Mock do compilador `ofs` para os testes do Ofsdap — um "fossil" de
 * mentira que fala o MESMO protocolo textual do `ofs fossil replay
 * --dig` real (passo, quadro, estrato, ver, onde, prompt "(fossil) ").
 *
 * Por que existir: a suíte precisa exercitar o adaptador DAP (enqua-
 * dramento, máquina de estados, análise das respostas) de forma deter-
 * minística e sem compilador instalado; o mock reproduz um traço fixo
 * de 7 passos com chamada de função (pilha de 2 quadros) e variáveis
 * conhecidas em cada ponto.
 *
 * Chamadas suportadas:
 *   fossil <arquivo.ofs> -o <saida.fossil> [-- args]   gravação fake
 *   fossil replay --dig <arquivo.fossil>               mini-replay
 *
 * O traço (arquivo "prog.ofs" — o caminho vem do cabeçalho do
 * .fossil, como no formato real):
 *
 *   passo 1  main L13   forge resultados = [...]      (pilha: main)
 *   passo 2  main L13
 *   passo 3  main L14   resultados = [...] chamada    (pilha: main)
 *   passo 4  fatorial L5  if (n <= 1)                 (pilha: fatorial, main)
 *   passo 5  fatorial L8  return n * fatorial(n-1)    (pilha: fatorial, main)
 *   passo 6  main L16   cycle (i...)                  (pilha: main)
 *   passo 7  main L19   echo("pronto")                (pilha: main)
 *   fim: passo 7, código 0
 *
 * Estrato por passo: 1–3 sem locais; 4–5 com n; 6–7 com resultados
 * (Array multilinha, para testar o colapso em um valor) e i.
 */

"use strict";

const fs = require("fs");
const path = require("path");

const args = process.argv.slice(2);

if (args.length === 0 || args[0] === "--version") {
  if (args[0] === "--version") {
    process.stdout.write("ofs 9.9.9-mock-dap\n");
    process.exit(0);
  }
  process.exit(127);
}

// ----------------------------------------------------------- gravação

if (args[0] === "fossil" && args[1] !== "replay") {
  // ofs fossil prog.ofs -o saida.fossil [-- args...]
  const idxO = args.indexOf("-o");
  if (idxO === -1 || !args[idxO + 1]) {
    process.stderr.write("mock: falta -o saida.fossil\n");
    process.exit(2);
  }
  const programa = args[1];
  const saida = args[idxO + 1];
  if (!fs.existsSync(programa)) {
    process.stderr.write(`mock: nao foi possivel abrir arquivo: ${programa}\n`);
    process.exit(1);
  }
  const abs = path.resolve(programa);
  fs.writeFileSync(
    saida,
    `OFS-FOSSIL 1\nS 12345 7\n${abs}\nF 7 0 0\n`
  );
  process.stderr.write(`ofs fossil: gravado em ${saida} (0 chamadas externas, 7 passos)\n`);
  process.exit(0);
}

if (args[0] === "fossil" && args[1] === "replay") {
  if (!args.includes("--dig")) {
    process.exit(0); // o Ofsdap sempre usa --dig
  }
  const idxF = args.indexOf("--dig");
  const fossil = args[idxF + 1];
  let cabecalho;
  try {
    cabecalho = fs.readFileSync(fossil, "utf8").split("\n");
  } catch {
    process.stderr.write(`ofs fossil replay: '${fossil}' nao existe\n`);
    process.exit(2);
  }
  const ARQUIVO = cabecalho[2]; // caminho do principal (como no formato real)

  // ---------------------------------------------------------- o traço
  const TRACO = [
    { linha: 13, vein: "main", pilha: [[13, "main"]] },
    { linha: 13, vein: "main", pilha: [[13, "main"]] },
    { linha: 14, vein: "main", pilha: [[14, "main"]] },
    { linha: 5, vein: "fatorial", pilha: [[5, "fatorial"], [14, "main"]] },
    { linha: 8, vein: "fatorial", pilha: [[8, "fatorial"], [14, "main"]] },
    { linha: 16, vein: "main", pilha: [[16, "main"]] },
    { linha: 19, vein: "main", pilha: [[19, "main"]] },
  ];
  const FIM = { passo: 7, codigo: 0 };

  const FONTES = {
    13: "    forge resultados = [fatorial(3), fatorial(4), fatorial(5)];",
    14: "    forge x = fatorial(3);",
    5: "    if (n <= 1) {",
    8: "    return n * fatorial(n - 1);",
    16: "        cycle (forge i = 0; i < 3; i++) {",
    19: '    echo("pronto");',
  };

  let atual = 0; // índice no TRACO (passo = atual + 1)
  let fimImpresso = false;

  const saida = (...l) => process.stdout.write(l.join("") + "\n");

  function imprimirPasso() {
    const t = TRACO[atual];
    const passo = atual + 1;
    saida(`fossil: passo ${passo} | ${ARQUIVO}:${t.linha} | vein ${t.vein}`);
    saida(`  ${t.linha} | ${FONTES[t.linha] || ""}`);
    t.pilha.forEach(([linha, vein], i) => {
      saida(`fossil: quadro ${i} | ${ARQUIVO}:${linha} | vein ${vein}`);
    });
    // o programa imprime uma linha por passo executado (como o replay
    // real, que mostra a saída conforme avança)
    saida(`saida ${passo}`);
  }

  function imprimirFim() {
    if (!fimImpresso) {
      saida(`fossil: fim do programa (passo ${FIM.passo}, codigo ${FIM.codigo})`);
      fimImpresso = true;
    }
  }

  function estratoPara(passo) {
    if (passo <= 3) {
      return ["  locais:", "    (nenhum)", "  globais:", "    (nenhum)"];
    }
    if (passo <= 5) {
      return ["  locais:", "    n: stone = 3", "  globais:", "    (nenhum)"];
    }
    return [
      "  locais:",
      "    resultados: Array = [",
      "        6,",
      "        24,",
      "        120",
      "    ]",
      "    i: stone = 0",
      "  globais:",
      "    (nenhum)",
    ];
  }

  function irParaPasso(p) {
    if (p < 1) p = 1;
    if (p > TRACO.length) {
      atual = TRACO.length - 1;
      imprimirPasso();
      process.stdout.write("fossil: o alvo nao foi alcancado\n");
      imprimirFim();
      return;
    }
    atual = p - 1;
    imprimirPasso();
  }

  // --------------------------------------------------- loop interativo
  let primeira = true; // (a saída inicial já foi impressa; guarda só p/ clareza)
  const leitor = require("readline").createInterface({
    input: process.stdin,
  });

  function prompt() {
    process.stdout.write("(fossil) ");
  }

  leitor.on("line", (linha) => {
    linha = linha.trim();
    let m;
    if ((m = /^segue(?:\s+(\d+))?$/.exec(linha))) {
      const n = m[1] ? Number(m[1]) : 1;
      for (let k = 0; k < n; k++) {
        if (atual + 1 >= TRACO.length) {
          if (atual + 1 === TRACO.length) {
            // avança para "depois do fim": imprime o fim uma vez
            atual++;
            imprimirFim();
          }
          break;
        }
        atual++;
        if (n === 1 || k === n - 1) {
          // o passo de pouso imprime cabeçalho e pilha (comportamento
          // real: segue 1 é verboso; segue N só mostra a saída dos
          // passos intermediários e o cabeçalho do pouso)
          imprimirPasso();
        } else {
          saida(`saida ${atual + 1}`);
        }
      }
    } else if ((m = /^cava(?:\s+(\d+))?$/.exec(linha))) {
      const n = m[1] ? Number(m[1]) : 1;
      for (let k = 0; k < n && atual > 0; k++) {
        atual--;
        imprimirPasso();
      }
      fimImpresso = false; // voltou no tempo: o fim não aconteceu mais
    } else if ((m = /^ir\s+(.+)$/.exec(linha))) {
      const alvo = m[1].trim();
      const mL = /^L(\d+)$/.exec(alvo);
      const mArq = /^(.+\.ofs):(\d+)$/.exec(alvo);
      const mNum = /^(\d+)$/.exec(alvo);
      const mVein = /^(\S+)$/.exec(alvo);
      if (mL) {
        const linhaAlvo = Number(mL[1]);
        let achou = -1;
        for (let k = atual; k < TRACO.length; k++) {
          if (TRACO[k].linha === linhaAlvo) {
            achou = k;
            break;
          }
        }
        if (achou === -1) {
          saida(`fossil: o alvo nao aparece depois do passo ${atual + 1}; ficou no passo ${atual + 1}`);
        } else {
          atual = achou;
          imprimirPasso();
        }
      } else if (mArq) {
        // mesmo tratamento: linha no arquivo principal
        const linhaAlvo = Number(mArq[2]);
        let achou = -1;
        for (let k = atual; k < TRACO.length; k++) {
          if (TRACO[k].linha === linhaAlvo) {
            achou = k;
            break;
          }
        }
        if (achou === -1) {
          saida(`fossil: o alvo nao aparece depois do passo ${atual + 1}; ficou no passo ${atual + 1}`);
        } else {
          atual = achou;
          imprimirPasso();
        }
      } else if (mNum) {
        irParaPasso(Number(mNum[1]));
      } else if (mVein && !["sai"].includes(alvo)) {
        // vein pelo nome: primeira ocorrência à frente
        let achou = -1;
        for (let k = atual; k < TRACO.length; k++) {
          if (TRACO[k].vein === alvo) {
            achou = k;
            break;
          }
        }
        if (achou === -1) {
          saida(`fossil: o alvo nao aparece depois do passo ${atual + 1}; ficou no passo ${atual + 1}`);
        } else {
          atual = achou;
          imprimirPasso();
        }
      } else {
        saida(`  comando desconhecido: ${linha} (ajuda lista os comandos)`);
      }
    } else if (linha === "estrato") {
      for (const l of estratoPara(atual + 1)) saida(l);
    } else if ((m = /^ver\s+(\S+)$/.exec(linha))) {
      const nome = m[1];
      const passo = atual + 1;
      const tabela = {
        n: "  n: stone = 3",
        i: "  i: stone = 0",
        resultados: "  resultados: Array = [\n        6,\n        24,\n        120\n    ]",
      };
      if (passo <= 3 || !(nome in tabela)) {
        saida(`  '${nome}' nao existe neste ponto`);
      } else {
        saida(tabela[nome]);
      }
    } else if (linha === "onde") {
      const t = TRACO[Math.min(atual, TRACO.length - 1)];
      const passo = Math.min(atual + 1, TRACO.length);
      saida(`fossil: passo ${passo} | ${ARQUIVO}:${t.linha} | vein ${t.vein}`);
      saida(`  ${t.linha} | ${FONTES[t.linha] || ""}`);
      t.pilha.forEach(([linha, vein], i) => {
        saida(`fossil: quadro ${i} | ${ARQUIVO}:${linha} | vein ${vein}`);
      });
    } else if (linha === "sai" || linha === "q") {
      leitor.close();
      process.exit(0);
    } else {
      saida(`  comando desconhecido: ${linha} (ajuda lista os comandos)`);
    }
    prompt();
  });

  // o replay real imprime o passo 1 e o prompt logo ao subir
  imprimirPasso();
  prompt();
  process.exitCode = 0;
} else {
  process.stderr.write(`mock: subcomando não suportado: ${args.join(" ")}\n`);
  process.exit(127);
}
