# Ofsdap

**Ofsdap** é o adaptador do **Debug Adapter Protocol (DAP)** para a
linguagem **OFS** (Obsidian Fault Script) — usável no VS Code e no
Neovim (nvim-dap), escrito em Node puro, sem dependências além do
próprio Node.

A depuração usa o gravador/replayer oficial do compilador (`ofs
fossil`): o `launch` grava a execução e a sessão anda pela gravação
com `ofs fossil replay --dig`. Por isso o Ofsdap consegue coisa que
depuradores comuns não conseguem:

* **voltar no tempo** (`stepBack`, `reverseContinue`);
* depurar **programas que já caíram** (a gravação existe mesmo com
  erro em tempo de execução);
* a sessão é **determinística**: mesma gravação, mesmos passos.

O nome do produto é **Ofsdap**; "OFS" é o nome da linguagem (ver
`NOTICE`).

## Mensagens DAP

| Pedido | O que faz |
|---|---|
| `initialize` | capacidades do adaptador |
| `launch` | grava com `ofs fossil` (num temporário, o programa fica no lugar) e sobe o replay |
| `setBreakpoints` | breakpoints por arquivo e linha (casamento por nome-base, como o fossil); condição `nome == literal` |
| `configurationDone` | começa: para na entrada (padrão) ou corre ao primeiro breakpoint |
| `threads` | uma thread (`main`) |
| `stackTrace` | a pilha do `onde` do fossil, quadro a quadro — inclusive em recursão |
| `scopes`, `variables` | locais e globais do quadro do topo (`estrato`); Array e monolith vêm como um valor só |
| `evaluate` | só nome de variável do quadro do topo (`ver`); expressões são recusadas |
| `continue` | corre ao próximo breakpoint ou ao fim |
| `next` | passo por cima (a chamada inteira num passo) |
| `stepIn` | um passo (entra na chamada) |
| `stepOut` | sai da vein atual |
| `disconnect` | encerra o replay e apaga a gravação |
| `stepBack` | um passo para trás no tempo (`cava 1`) |
| `reverseContinue` | volta ao breakpoint anterior |

Argumentos de `launch`: `program` (obrigatório), `cwd`,
`stopOnEntry` (padrão `true`), `args` (vão à gravação como
`ofs fossil arq.ofs -- args`; o programa lê com `process.args()`),
`stdinFile` (entrada padrão da gravação — para programas que leem
com `etch`) e `ofsPath` (launcher do compilador).

## Requisitos

* Node.js 18 ou mais novo (sem dependências npm);
* compilador `ofs` instalado, procurado nesta ordem: `ofsPath` do
  launch, `OFSDAP_OFS`, `LAPIDA_OFS` e `ofs` no PATH;
* o launcher do `ofs` precisa do `clang` no `PATH` em toda execução
  (o launcher detecta recursos do LLVM ao subir);
* voltar no tempo (`stepBack`/`reverseContinue`) precisa de `fork`
  (Linux, Android/Termux, macOS); no Windows só `--to` para a frente.

## Como usar no VS Code

O adaptador fala DAP por stdio; aponte a extensão de depuração que
você usa para executáveis DAP com `command: node, args:
[caminho/do/ofsdap.js]`. Um `launch.json` pronto está em
`configs/launch.json`.

## Como usar no Neovim

`configs/nvim-dap.lua` tem a configuração do nvim-dap pronta
(`dap.adapters.ofsdap` + `dap.configurations.ofs`).

## Como testar

```bash
node ofsdap.teste.js
```

A suíte roda **sem internet**. Os testes de protocolo usam um mock
(`tests/mock-ofs.js`) que fala o mesmo formato textual do
`fossil replay --dig` real — cobrem enquadramento DAP, máquina de
estados e mapeamento DAP ↔ fossil. Os três testes `[ofs real]` usam o
compilador de verdade quando disponível (`LAPIDA_OFS`, `OFSDAP_OFS`
ou `ofs` no PATH) e pulam com aviso quando não está (com variável
explícita inválida, falham — mesmo contrato da Lapida).

Cobertura: sessão completa com breakpoints/pilha/variáveis/passos,
next/stepIn/stepOut por profundidade de pilha, continue ao fim com
`exited`/`terminated`, eventos `output` da saída do programa,
stepBack e reverseContinue, launch sem `program` recusado,
breakpoint além do fim do arquivo não verificado, limpeza dos
temporários, `analisarEstrato` com Array multilinha, e integração
real: sessão com recursão, voltar no tempo e gravação com entrada
via `stdinFile`.

## Como funciona por dentro

1. `launch` copia nada: grava com `ofs fossil arq.ofs -o <tmp>.fossil`
   (o `.fossil` nasce num diretório temporário apagado no
   `disconnect`; o programa fica no lugar — os `attach {F:…}`
   relativos continuam resolvendo e os quadros da pilha apontam para
   o arquivo do usuário).
2. A sessão controla `ofs fossil replay --dig` por stdin/stdout: cada
   comando termina quando o prompt `(fossil) ` volta.
3. O parser lê `fossil: passo N | arquivo:linha | vein nome`,
   `fossil: quadro N | …` e `fossil: fim do programa (passo N,
   codigo C)`; o resto é a saída do programa, que vira eventos DAP
   `output`.
4. `continue` sem breakpoints corre até o fim com `segue <grande>`
   (que transmite a saída do programa); com breakpoints anda um
   passo por vez conferindo a linha — o mesmo custo do depurador
   oficial (ver LIMITES.md).

## Estrutura

```
ofsdap.js            o adaptador (stdio DAP)
ofsdap.teste.js      testes (node:test; sem internet)
configs/launch.json  exemplo para VS Code
configs/nvim-dap.lua exemplo para nvim-dap
exemplos/fatorial.ofs  programa de exemplo (vein recursiva + laço)
tests/mock-ofs.js    mock do fossil para os testes de protocolo
```

## Licença e atribuição

Apache-2.0 (texto integral em `LICENSE`). Detalhes de marca e
conteúdos de terceiros em `NOTICE`; limitações honestas em
`LIMITES.md`.
