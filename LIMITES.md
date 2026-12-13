# Limites do Ofsdap

O que o adaptador consegue entregar hoje, e por quê — sem maquiar.

## Limites vindos do compilador (fossil)

Estes vêm do mecanismo de gravação/replay do `ofs fossil` (v3.0.13) e
foram verificados na prática contra o compilador:

* **Uma thread só.** A gravação é de um fluxo linear de passos; não
  há threads de usuário no traço. `threads` sempre responde `main`.
* **Variáveis só do quadro do topo.** O `estrato` do fossil mostra
  os locais e globais do passo atual; não há comando para inspecionar
  um quadro arbitrário da pilha. `scopes` com `frameId` diferente de
  0 devolve vazio.
* **`continue` com breakpoints anda passo a passo.** Cada passo é um
  comando no replay (ida e volta pelo pipe). Em programas com muitos
  milhares de passos (ex.: recursão funda) o continue com breakpoints
  é lento — mesma característica do depurador do upstream. Sem
  breakpoints o fim é alcançado de uma vez (`segue <grande>`).
* **Passo = statement.** O traço marca fronteiras de comando: nem
  toda linha do fonte gera um passo (ex.: um `return` com chamada é
  atribuído ao fim da vein). Um breakpoint numa linha que nunca gera
  passo simplesmente nunca para — o adaptador só consegue verificar
  que a linha existe no arquivo.
* **O traço desce para a stdlib.** Os passos incluem as veins da
  biblioteca padrão (ex.: `etch` em `io.ofs`); a pilha e os passos
  mostram arquivos da stdlib instalada — como um depurador C mostra
  quadros de libc.
* **Programas de UI não são gravados** (eventos X11/Android não são
  capturados pelo fossil, limitação documentada do upstream).
* **Gravação ≠ sessão viva.** O `launch` executa o programa UMA vez
  para gravar; a depuração é um replay determinístico. Editar o
  arquivo durante a sessão pode divergir (o fossil avisa se o hash
  do fonte mudou); para re-depurar código novo, refaça o launch.
* **Voltar no tempo precisa de `fork`** (Linux, Android/Termux,
  macOS). No Windows, `stepBack`/`reverseContinue` não funcionam (o
  adaptador declara `supportsStepBack: false` lá).
* **Sem `scanf`/`fscanf`** na gravação (limitação do fossil); o
  programa deve ler com `read`/`fgets` + `sscanf` — os exemplos da
  linguagem (ex.: `etch`) usam o caminho suportado.

## Limites do adaptador (versão atual)

* **`evaluate` só resolve nome de variável.** Um nome (`n`) vira
  `ver n` do fossil: devolve valor e tipo, só leitura (não avança
  nem volta o replay). Expressões (`n + 1`, `a.b`, `x[0]`, chamadas)
  são recusadas com erro: o fossil não avalia expressão arbitrária.
  Só o quadro do topo (`frameId` 0) tem variáveis.
* **Condição de breakpoint só `nome == literal`.** Aceita inteiro
  (inclusive negativo), `true`/`false` e texto entre aspas sem
  aspas nem barras dentro. Qualquer outra forma (`!=`, `<`, `&&`,
  `n + 1 == 3`, ponto flutuante, texto com escape) deixa o
  breakpoint não verificado, com a mensagem. A comparação é com o
  texto que o fossil imprime: `2.50` não casa com `2.5`, e um Array
  nunca casa. Cada passo que cai numa linha com condição custa um
  `ver` extra no replay.
* **`hitCondition` e `logMessage` não são suportados** (são
  ignorados). Sem pontos de inspeção (watchpoints).
* **Pedidos andam em fila**, um de cada vez, na ordem em que chegam.
  Um `continue` longo atrasa os pedidos seguintes; `disconnect` é
  a exceção e passa direto.
* **Sem `restart`/`terminate`** como pedidos dedicados: refaça o
  launch (o adaptador derruba a sessão anterior ao receber um novo
  `launch`).
* **Breakpoints casam por nome-base de arquivo** (como o upstream
  documenta para o DAP): dois arquivos com o mesmo nome-base em
  pastas diferentes não são distinguidos no casamento de linha.

## Não implementado e por quê

Nada foi inventado além do que o compilador fornece: não existe API
de breakpoint nativo no interpretador, e o caminho oficial para
depuração é o `fossil` — foi o que este adaptador usa.
