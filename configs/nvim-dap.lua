-- Exemplo de configuração do Ofsdap para o nvim-dap (Neovim).
--
-- Coloque em lua/plugins/ofsdap.lua (Lazy) ou no seu init.lua,
-- ajustando o caminho do adaptador. Depois: :lua require("dap").continue()
-- abre o seletor com "Ofsdap: depurar arquivo atual".

local dap = require("dap")

-- O adaptador é um servidor DAP por executável (stdio), Node puro —
-- o mesmo transporte que o servidor de linguagem do ecossistema usa
-- como referência.
dap.adapters.ofsdap = {
  type = "executable",
  command = "node",
  args = { vim.fn.expand("~/caminho/do/ofsdap/ofsdap.js") },
  -- opcional, se o compilador não estiver no PATH:
  -- env = { OFSDAP_OFS = "/usr/local/bin/ofs" },
}

dap.configurations.ofs = {
  {
    name = "Ofsdap: depurar arquivo atual",
    type = "ofsdap",
    request = "launch",
    program = function()
      return vim.fn.expand("%:p")
    end,
    stopOnEntry = true,
    -- Opcionais:
    -- args = { "arg1", "arg2" },      -- argumentos ao programa
    -- stdinFile = "entrada.txt",      -- entrada padrão da gravação
    -- ofsPath = "/usr/local/bin/ofs", -- launcher do compilador
  },
  {
    name = "Ofsdap: depurar com entrada de arquivo",
    type = "ofsdap",
    request = "launch",
    program = function()
      return vim.fn.expand("%:p")
    end,
    stdinFile = function()
      return vim.fn.input("Arquivo de entrada: ", "entrada.txt", "file")
    end,
  },
}

-- Dicas de teclado (padrão do nvim-dap):
--   <F5>        continue / iniciar
--   <F10>       next (passo por cima)
--   <F11>       stepIn (entra)
--   <S-F11>     stepOut (sai)
--   <F9>        breakpoint na linha
--   <S-F5>      disconnect
-- Com o Ofsdap dá também para VOLTAR NO TEMPO (se o seu cliente expõe):
--   stepBack (cava) e reverseContinue — veja LIMITES.md do projeto.
