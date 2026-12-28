# Mapa ETCLOVG do harness v2

Este mapa liga cada capacidade da v2 à camada correspondente e ao problema de harness longo. As seções citadas vêm do survey *Agent Harness Engineering: A Survey*. O texto do survey não é reproduzido aqui.

| Capacidade | Camada | Problema |
|---|---|---|
| Branch de resultado durável | L, E | Execução longa que termina sem artefato revisável (§7.4, §12.2) |
| Journal e reconstrução de estado | L, O | Snapshot sozinho não basta para retomar depois de queda (§7.4, §6.1) |
| Lease da execução | L, G | Dois processos não podem dirigir a mesma execução |
| Checkpoint e salvamento | E, L | Trabalho parcial não deve ser descartado na retomada (§12.2) |
| Handoff estruturado | C, L | A passagem de trabalho precisa de intenção, restrição, evidência e decisão pendente (§12.4) |
| Ledger de progresso | C | Deriva de contexto faz o agente repetir trabalho já aceito (§5.7, §5.4) |
| Integração transacional | L, V | Conflito de merge não pode apagar o trabalho da tarefa (§10) |
| Orçamento e estagnação | O, G | Loop sem progresso consome tempo e custo (§9.5, §11.1) |
| Preflight | E, V | Falha de ambiente não deve ser atribuída ao agente (§8.3) |
| Diagnóstico e gate instável | V, O | Passou ou falhou não diz qual camada corrigir (§12.3, §8.5) |
| Aprovação ligada ao diff | G | A pessoa autoriza a mudança exata que será integrada (§9.2, §9.7) |
| Cadeia de auditoria e lint | G, O | A trilha precisa de política versionada e prova de integridade (§9.5, §9.4) |

## Leitura operacional

- Feedforward: manifesto, preflight, handoff, política e orçamento entram antes da ação.
- Feedback: gate, diagnóstico, conflito, estagnação e auditoria entram depois da ação.
- Aprovação é o ponto em que o controle volta para uma pessoa, com o pacote de evidência da mudança.
