# IA

Bruno Maia. 25 anos em engenharia de software, 10 em IA aplicada em produção.

Gerar código e texto com IA ficou barato. O problema de engenharia em produção é outro: coordenar agentes que rodam por muito tempo, isolar cada mudança, verificar o resultado antes de aceitar e manter governança humana clara.

Este repositório tem dois pilares.

## harness

Harness open source para orquestrar vários agentes em um fluxo de trabalho real.

O coordenador lê um manifesto com tarefas e dependências, agenda o que já pode rodar em paralelo, executa cada tarefa em um worktree Git isolado e só marca a tarefa como concluída depois dos gates de verificação. A versão 2 guarda o resultado em um branch entregável, sobrevive a queda do processo, retoma trabalho interrompido, resolve conflito de integração, controla orçamento, diagnostica a causa da falha, amarra a aprovação ao diff revisado e mantém uma trilha de auditoria com hash encadeado.

O adaptador local determinístico permite rodar o demo e os testes sem chave de API. Adaptadores de linha de comando ligam o mesmo fluxo a agentes reais.

Comece por [harness/README.md](harness/README.md). O mapa das camadas está em [harness/docs/etclovg-map.md](harness/docs/etclovg-map.md).

```bash
git clone https://github.com/brunodanielmaia/IA.git
cd IA/harness
npm install
npm test
npm run demo
```

## skills

Skills de engenharia e operação para fluxos de produção. Cada pasta tem um `SKILL.md` com o momento de uso, o método e o critério de entrega.

| Skill | Uso |
|---|---|
| [revisor-de-codigo](skills/revisor-de-codigo/SKILL.md) | Revisão de diff com foco em bug, segurança e teste |
| [depuracao-sistematica](skills/depuracao-sistematica/SKILL.md) | Causa raiz com reprodução, hipótese e verificação |
| [commits-e-pull-requests](skills/commits-e-pull-requests/SKILL.md) | Commits e PRs legíveis, com escopo e evidência |
| [pesquisa-com-fontes](skills/pesquisa-com-fontes/SKILL.md) | Pesquisa com fonte primária, checagem cruzada e citação |
| [ata-de-reuniao](skills/ata-de-reuniao/SKILL.md) | Ata com decisão, responsável, prazo e pendência |

Instalação e uso estão em [skills/README.md](skills/README.md).

## Autor

- Substack: https://brunodanielmaia.substack.com
- LinkedIn: https://www.linkedin.com/in/brunodanielmaia
- Instagram: https://www.instagram.com/brunomaia.ia
- X: https://x.com/brunodanielmaia

## Licença

[MIT](LICENSE). Use, copie, modifique e compartilhe, mantendo o aviso de licença.
