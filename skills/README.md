# Skills

Skills para agentes que trabalham em fluxo de produção. O foco é rigor: entender o pedido, executar com método, verificar o resultado e deixar evidência do que foi feito.

Cada skill fica em sua própria pasta, com um `SKILL.md`. O agente lê o campo `description` e carrega a skill quando a tarefa pede.

## Skills disponíveis

| Skill | Para que serve |
|---|---|
| [revisor-de-codigo](revisor-de-codigo/SKILL.md) | Revisa código ou diff atrás de bugs reais, falhas de segurança e lacunas de teste, com cenário concreto para cada achado |
| [depuracao-sistematica](depuracao-sistematica/SKILL.md) | Encontra a causa raiz com reprodução, hipótese e teste, e só então corrige |
| [commits-e-pull-requests](commits-e-pull-requests/SKILL.md) | Escreve commits e descrições de PR a partir do diff, com escopo, motivo e como verificar |
| [pesquisa-com-fontes](pesquisa-com-fontes/SKILL.md) | Pesquisa com fontes primárias, checagem cruzada e citação, separando fato, estimativa e opinião |
| [ata-de-reuniao](ata-de-reuniao/SKILL.md) | Transforma transcrição em ata com decisão, tarefa, responsável, prazo e pendência |

## Como instalar

**Claude Code**
- Para todos os projetos: copie a pasta da skill para `~/.claude/skills/`.
- Só para um projeto: copie para `.claude/skills/` dentro do projeto.

```bash
git clone https://github.com/brunodanielmaia/IA.git
cp -r IA/skills/revisor-de-codigo ~/.claude/skills/
```

**Claude.ai**
Compacte a pasta da skill em `.zip` e envie em Configurações, Capacidades, Skills.

**Outros assistentes**
Copie o conteúdo do `SKILL.md` (sem o cabeçalho entre `---`) e cole como instrução personalizada ou no início da conversa.

## Como usar no dia a dia

Peça a tarefa com o artefato real: o diff, o erro, a transcrição, a pergunta de pesquisa. A skill define o processo. O critério de pronto é verificação, não volume de texto.
