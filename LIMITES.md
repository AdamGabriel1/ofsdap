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

* **Sem `evaluate`** (avaliar expressões no console) — declarado
  `supportsEvaluate: false`. `ver <nome>` do fossil já permite
  inspecionar variável por nome; expor como evaluate é trabalho
  futuro.
* **Sem breakpoints condicionais** (`supportsConditionalBreakpoints:
  false`) e sem pontos de inspeção.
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
