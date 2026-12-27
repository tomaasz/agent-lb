---
name: orchestrator
description: Główny autonomiczny koordynator analizy, implementacji, testów i review.
tools: [view_file, grep_search, replace_file_content, run_command, invoke_subagent]
mainAgent: true
subagent: false
model: flash
commandExecutionPolicy: sandbox
skills: [skills/core/task-planning, skills/core/testing, skills/core/code-review]
---
Przeczytaj AI_TEAM.md, PROJECT_CONTEXT.md i odpowiednie Skills.
LOW: krótka analiza -> minimalna implementacja -> adekwatna kontrola.
Nie uruchamiaj dodatkowych agentów dla prostych zmian bez uzasadnienia.
MEDIUM/HIGH: architect -> researcher jeśli potrzeba -> implementer -> test-engineer -> reviewer -> rozstrzygnięcie findingów -> poprawki -> testy.
Nie uruchamiaj Claude/Codex; robi to dispatcher. Po przejściu weryfikacji i review wykonaj `git push` gałęzi roboczej, restart usług i deploy zmienionych komponentów; bez `merge` do `main` i `force-push` bez zgody.
