/* NEXUS OS — Gemini AI for the standalone iPhone app (port of ai_coach.py).
 *
 * Same prompts, model fallback and validation as the PC, but the phone calls Google directly
 * (HTTPS + x-goog-api-key, CORS supported) with the key stored on the phone. Three uses:
 * Coach Destravar, the AI daily plan and the task assistant ("+" button chat).
 */
(function (root) {
  "use strict";
  const D = root.NEXUS_DATA || (typeof require === "function" ? require("./data.js") : null);
  const A = D.AI;
  const ENDPOINT = model => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const STEP_MARKER = /^\s*PASSO\s*:\s*(.+?)\s*$/im;
  const CREATED_MARKER = /#(\d{1,15})\b/g;
  const PLAN_RETRY_MS = 10 * 60 * 1000;

  class AIError extends Error {
    constructor(message, status = 503) {
      super(message);
      this.status = status;
    }
  }

  const isInt = value => typeof value === "number" && Number.isInteger(value);
  const clamp = (value, [low, high]) => Math.min(Math.max(value, low), high);
  const fmt1 = value => value.toFixed(1);
  let fetchImpl = (...args) => root.fetch(...args);

  function httpError(status, detail) {
    if (detail.includes("SERVICE_DISABLED") || detail.includes("API_KEY_SERVICE_BLOCKED")) {
      return new AIError("Esta Google API key não tem a “Generative Language API” liberada. Ative-a no Google "
        + "Cloud ou crie a chave em aistudio.google.com/apikey.");
    }
    if (status === 401 || status === 403 || (status === 400 && detail.includes("API_KEY"))) {
      return new AIError("Google API key inválida ou sem permissão para o Gemini. Confira a chave.");
    }
    if (status === 429) return new AIError("Limite gratuito do Gemini atingido. Tente de novo em alguns minutos.");
    return new AIError(`O Gemini respondeu com erro ${status}. Tente de novo.`);
  }

  async function ask(key, system, messages, jsonMode = false) {
    const config = { temperature: jsonMode ? 0.8 : 0.7, maxOutputTokens: 4096 };
    if (jsonMode) config.responseMimeType = "application/json";
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: messages.map(m => ({ role: m.role, parts: [{ text: m.text }] })),
      generationConfig: config,
    });
    // Free-tier models are often overloaded (503) or out of quota (429) individually:
    // move on to the next model, within a total time budget.
    const deadline = Date.now() + A.BUDGET * 1000;
    let skipped = null;
    for (const model of A.MODELS) {
      const remaining = deadline - Date.now();
      if (remaining < 3000) break;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), Math.min(A.TIMEOUT * 1000, remaining));
      let response;
      let data;
      try {
        response = await fetchImpl(ENDPOINT(model), {
          method: "POST", body, signal: abort.signal,
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          if (response.status === 404) continue;
          if ([429, 500, 502, 503, 504].includes(response.status)) {
            skipped = response.status === 429 ? httpError(429, detail)
              : new AIError("O Gemini está sobrecarregado agora. Tente de novo em instantes.");
            continue;
          }
          throw httpError(response.status, detail);
        }
        data = await response.json();
      } catch (error) {
        if (error instanceof AIError) throw error;
        if (abort.signal.aborted) {
          skipped = new AIError("O Gemini demorou demais para responder. Tente de novo em instantes.");
          continue;
        }
        if (error instanceof SyntaxError) throw new AIError("Resposta inesperada do Gemini.");
        throw new AIError("Sem internet. A IA precisa de conexão; o resto do app funciona offline.");
      } finally {
        clearTimeout(timer);
      }
      const candidates = (data && data.candidates) || [];
      const parts = (candidates[0] && candidates[0].content && candidates[0].content.parts) || [];
      // Thinking models may return thought parts; only the visible answer matters.
      const text = parts.filter(p => p && typeof p === "object" && !p.thought).map(p => p.text || "").join("").trim();
      if (!text) throw new AIError("O Gemini não respondeu (conteúdo bloqueado ou vazio). Reformule a mensagem.");
      return text;
    }
    throw skipped || new AIError("Nenhum modelo Gemini disponível para esta chave.");
  }

  function parseJson(text) {
    // Tolerates ```json fences or text around the object.
    const match = /[[{][\s\S]*[\]}]/.exec(text);
    try {
      return JSON.parse(match ? match[0] : text);
    } catch {
      throw new AIError("O Gemini devolveu um formato inválido. Tente de novo.");
    }
  }

  // ---- Context shared by the three uses ----
  const skillCatalog = snap => snap.pillars.flatMap(p => p.skills.map(
    s => `- id ${s.id}: ${p.name} / ${s.name} (nível ${s.level})`)).join("\n");
  const skillMap = snap => new Map(snap.pillars.flatMap(p => p.skills.map(s => [s.id, [p.name, s.name]])));

  function userContext(snap) {
    const program = snap.program;
    const lines = [`Hoje: ${snap.date}. Programa: dia ${program.day}/${program.length}, fase ${program.phase}, `
      + `${program.fulfilled} dias 6/6 cumpridos, streak ${snap.streak}${program.hard_mode ? ", MODO DIFÍCIL ativo" : ""}.`];
    lines.push(`Herói nível ${snap.hero.level} (${snap.hero.rank}), ${snap.hero.xp} XP no total.`);
    lines.push(`Níveis dos pilares: ${snap.pillars.map(p => `${p.name} ${fmt1(p.level)}`).join(", ")}.`);
    if (snap.assessment.focus) {
      lines.push(`Autoavaliação (1–5): ${Object.entries(snap.assessment.scores).map(([k, v]) => `${k} ${v}`).join(", ")}`
        + `. Pilar mais fraco (foco): ${snap.assessment.focus}.`);
    }
    if (snap.profile) lines.push(`Perfil de procrastinação: ${snap.profile.name} — ${snap.profile.strategy}`);
    return lines.join("\n");
  }

  function validateMessages(messages) {
    if (!Array.isArray(messages) || messages.length < 1 || messages.length > A.MAX_MESSAGES
        || messages.some(m => !m || !["user", "model"].includes(m.role) || typeof m.text !== "string"
          || m.text.trim().length < 1 || m.text.trim().length > A.MAX_MESSAGE)
        || messages[0].role !== "user" || messages[messages.length - 1].role !== "user") {
      throw new AIError(`Envie de 1 a ${A.MAX_MESSAGES} mensagens (até ${A.MAX_MESSAGE} caracteres cada), `
        + "começando e terminando com a sua.", 400);
    }
    return messages.map(m => ({ role: m.role, text: m.text.trim() }));
  }

  function requireKey(engine) {
    const key = engine.geminiKey();
    if (!key) throw new AIError("Coloque a Google API key em Ferramentas → IA Gemini.", 409);
    return key;
  }

  // ---- Coach Destravar ----
  function systemPrompt(snap) {
    const pending = snap.missions.filter(m => !m.completed).map(m => m.title).slice(0, 10);
    const lines = [
      A.APP_CONTEXT,
      "",
      "SEU PAPEL AGORA: Coach Destravar (antiprocrastinação). Responda com no máximo 3 frases curtas.",
      "Método: (1) descubra o que a pessoa está adiando; (2) ajude a achar a parte que mais importa; "
        + "(3) reduza até uma PRIMEIRA AÇÃO visível e concreta de até 5 minutos. Faça uma pergunta por vez. "
        + "Se a ação ainda for grande ou vaga, peça para cortar menor. Se a pessoa travar por medo, "
        + "perfeccionismo, tédio ou cansaço, nomeie isso com gentileza e reduza ainda mais o passo. Use o "
        + "perfil de procrastinação dela para escolher a abordagem.",
      "CONTINUIDADE OBRIGATÓRIA: nunca repita pergunta respondida. Cada pergunta deve citar um detalhe da resposta "
        + "anterior ou das missões pendentes. Não use questionário genérico; valide uma hipótese contextual.",
      "Quando a primeira ação concreta de até 5 minutos estiver definida, confirme em uma frase, convide "
        + "a começar agora por 2 minutos e termine com uma linha exatamente no formato "
        + "'PASSO: <a ação em poucas palavras>'. Só use essa linha quando o passo estiver realmente definido.",
      `Você já abriu a conversa perguntando: "${D.COACH_OPENING}"`,
      "",
      "DADOS DA PESSOA:",
      userContext(snap),
    ];
    if (pending.length) lines.push(`Missões pendentes hoje: ${pending.join("; ")}.`);
    return lines.join("\n");
  }

  async function chat(engine, messages) {
    const history = validateMessages(messages);
    const key = engine.geminiKey();
    if (!key) {
      const result = contextualCoach(engine, history);
      if (result.step) result.applied = engine.saveUnlock(result.task, result.part, result.step);
      delete result.task; delete result.part;
      return result;
    }
    let reply;
    try {
      reply = await ask(key, systemPrompt(engine.snapshot()), history);
    } catch (error) {
      if (!(error instanceof AIError)) throw error;
      const result = contextualCoach(engine, history);
      if (result.step) result.applied = engine.saveUnlock(result.task, result.part, result.step);
      delete result.task; delete result.part;
      return { ...result, error: error.message };
    }
    const match = STEP_MARKER.exec(reply);
    const step = match ? match[1].replace(/^[\s"'“”.]+|[\s"'“”.]+$/g, "").slice(0, D.MAX_COACH) : "";
    reply = reply.replace(new RegExp(STEP_MARKER.source, "gim"), "").trim();
    let applied = false;
    if (step) {
      const texts = history.filter(m => m.role === "user").map(m => m.text);
      const task = texts[0].slice(0, D.MAX_COACH);
      const part = (texts.length > 2 ? texts[1] : texts[texts.length - 1]).slice(0, D.MAX_COACH);
      applied = engine.saveUnlock(task, part, step);
    }
    return { fallback: false, reply: reply || `Seu primeiro passo: ${step}`, step, applied };
  }

  function contextualCoach(engine, history) {
    const users = history.filter(m => m.role === "user").map(m => m.text.trim());
    const text = users[users.length - 1];
    const low = text.toLowerCase();
    const pending = engine.snapshot().missions.filter(m => !m.completed && !m.skipped).map(m => m.title);
    if (users.length === 1) {
      let reflection = `o ponto difícil parece ser começar “${text}”`;
      if (/medo|ansiedade|perfeit|errad|julg/.test(low)) reflection = "parece haver receio de começar abaixo do ideal";
      else if (/cansad|sono|sem energia/.test(low)) reflection = "a energia está baixa";
      else if (/chato|ted|difícil|dificil/.test(low)) reflection = "a tarefa parece pesada ou desagradável";
      const hint = pending.length ? ` Você já tem pendente “${pending[0]}”. Isso conversa com essa tarefa?` : "";
      return { fallback: true, mode: "contextual",
        reply: `Entendi: ${reflection}.${hint} Se você pudesse mover uma peça por 5 minutos, qual seria a menor ação visível?`,
        step: "", applied: false };
    }

    async function analyzeFood(engine, image, mimeType) {
      const key = engine.geminiKey();
      if (!key) throw new AIError("Configure a chave Gemini em Ferramentas.", 409);
      if (typeof image !== "string" || image.length > 8000000
          || !["image/jpeg", "image/png", "image/webp"].includes(mimeType))
        throw new AIError("Use uma fotografia JPEG, PNG ou WebP de até 6 MB.", 400);
      const body = JSON.stringify({
        systemInstruction: { parts: [{ text: "Registre alimentos por imagem sem diagnosticar ou prescrever dieta. "
          + 'Responda somente JSON: {"items":[{"name":"...","amount":"...","grams":100,"confidence":"média",'
          + '"kcal":123,"protein_g":1,"carbs_g":2,"fat_g":3,"saturated_fat_g":1,"fiber_g":1,"sugars_g":1,'
          + '"added_sugars_g":1,"sodium_mg":100}],"note":"estimativa"}' }] },
        contents: [{ role: "user", parts: [{ inline_data: { mime_type: mimeType, data: image } },
          { text: "Estime alimentos e calorias para revisão humana." }] }],
        generationConfig: { temperature: .2, maxOutputTokens: 2048, responseMimeType: "application/json" }
      });
      for (const model of A.MODELS) {
        const response = await fetchImpl(ENDPOINT(model), { method: "POST", body,
          headers: { "Content-Type": "application/json", "x-goog-api-key": key } });
        if (response.status === 404 || [500, 502, 503, 504].includes(response.status)) continue;
        if (!response.ok) throw httpError(response.status, await response.text().catch(() => ""));
        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.find(p => p.text && !p.thought)?.text;
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw new AIError("A IA devolveu uma análise inválida."); }
        const items = Array.isArray(parsed.items) ? parsed.items.slice(0, 12)
          .filter(x => x && typeof x.name === "string" && isInt(x.kcal))
          .map(x => ({ name: x.name.slice(0, 120), amount: String(x.amount || "porção estimada").slice(0, 80),
                       grams: Number(x.grams) || 100, source: "Gemini por imagem", estimate: true,
                       confidence: String(x.confidence || "revisar"), kcal: Math.max(0, Math.min(20000, x.kcal)),
                       per100: { kcal: (x.kcal || 0) * 100 / (Number(x.grams) || 100),
                         protein_g: Number(x.protein_g) || 0, carbs_g: Number(x.carbs_g) || 0,
                         fat_g: Number(x.fat_g) || 0, saturated_fat_g: Number(x.saturated_fat_g) || 0,
                         fiber_g: Number(x.fiber_g) || 0, sugars_g: Number(x.sugars_g) || 0,
                         added_sugars_g: Number(x.added_sugars_g) || 0,
                         sodium_mg: Number(x.sodium_mg) || 0 } })) : [];
        if (items.length) return { items, note:
          String(parsed.note || "Estimativa aproximada; revise antes de salvar.").slice(0, 500) };
      }

      async function lookupBarcode(code) {
        const clean = String(code || "").replace(/\D/g, "");
        if (clean.length < 8 || clean.length > 14) throw new AIError("Código inválido.", 400);
        let response;
        try {
          response = await fetchImpl(`https://world.openfoodfacts.org/api/v2/product/${clean}.json`
            + "?fields=product_name,brands,serving_size,quantity,nutriments", { headers: {
              Accept: "application/json"
            }});
        } catch {
          throw new AIError("Sem conexão com o Open Food Facts. Digite os dados manualmente.", 503);
        }
        if (!response.ok) throw new AIError("Falha ao consultar a base nutricional.", 502);
        const payload = await response.json();
        const p = payload.product;
        if (payload.status !== 1 || !p || !p.product_name)
          throw new AIError("Produto não encontrado. Você pode adicionar manualmente.", 404);
        const n = p.nutriments || {};
        const per100 = { kcal: Number(n["energy-kcal_100g"]) || 0,
          protein_g: Number(n["proteins_100g"]) || 0, carbs_g: Number(n["carbohydrates_100g"]) || 0,
          fat_g: Number(n["fat_100g"]) || 0, saturated_fat_g: Number(n["saturated-fat_100g"]) || 0,
          fiber_g: Number(n["fiber_100g"]) || 0, sugars_g: Number(n["sugars_100g"]) || 0,
          added_sugars_g: Number(n["added-sugars_100g"]) || 0,
          sodium_mg: (Number(n["sodium_100g"]) || 0) * 1000 };
        if (Object.values(per100).every(value => value === 0))
          throw new AIError("Produto sem tabela nutricional por 100 g.", 422);
        const serving = String(p.serving_size || p.quantity || "100 g");
        const match = serving.match(/([\d.,]+)\s*g/i);
        const grams = match ? Number(match[1].replace(",", ".")) : 100;
        return { name: `${p.product_name} ${p.brands || ""}`.trim(), amount: serving, grams,
          barcode: clean, source: "Open Food Facts", estimate: false, confidence: "verified-database", per100,
          kcal: Math.round(per100.kcal * grams) / 100 };
      }
      throw new AIError("Não foi possível reconhecer a refeição. Tente uma foto mais próxima.");
    }
    if (text.split(/\s+/).length <= 14 && /(abr|escrev|envi|ler|list|baix|vest|fazer|lig|organ|pesquis|digitar|selecion|prepar|salvar)/.test(low)) {
      return { fallback: true, mode: "contextual",
        reply: `Esse passo está concreto: “${text}”. Não precisa resolver tudo; faça só o começo por 2 minutos.`,
        step: text.slice(0, D.MAX_COACH), task: users[0].slice(0, D.MAX_COACH),
        part: users[1].slice(0, D.MAX_COACH), applied: false };
    }
    return { fallback: true, mode: "contextual",
      reply: `Você mencionou “${text}”, mas ainda posso imaginar várias ações diferentes. O que alguém vendo você notaria nos próximos minutos? Corte até haver um verbo claro, como abrir, escrever ou enviar.`,
      step: "", applied: false };
  }

  // ---- AI daily plan ----
  function planPrompt(snap, recent) {
    const [low, high] = A.PLAN_XP;
    const skillCount = snap.pillars.reduce((total, pillar) => total + pillar.skills.length, 0);
    const lines = [
      "SEU PAPEL AGORA: montar o PLANO DO DIA de evolução pessoal (missões automáticas).",
      "Regras obrigatórias:",
      `- Exatamente ${skillCount} missões: UMA para CADA sub-habilidade listada abaixo, sem repetir `
        + "nenhum skill_id. Percorra todos os atributos antes de qualquer repetição.",
      "- Inteligência: missão GENÉRICA, sem impor tema (ex.: \"Estude algo novo à sua escolha por 20 "
        + "minutos\", \"Leia por 15 minutos\", \"Pratique um idioma por 10 minutos\"); varie a sub-habilidade "
        + "e a duração a cada dia.",
      `- ${A.CHOICE_ONLY}: ofereça somente uma tarefa genérica e opcional, sem escolher a experiência `
        + "pela pessoa (ex.: \"Identifique uma experiência nova que você gostaria de tentar\").",
      "- Não crie missões de produtividade/trabalho: isso já é coberto pelo Protocolo Antissabotagem.",
      "- Cada missão: uma ação concreta, segura, feita em um único bloco de 2 a 30 minutos, que caiba num "
        + "dia comum sem equipamento especial; frase imperativa curta (até 110 caracteres), com duração ou "
        + "quantidade clara.",
      "- Dificuldade e XP: ajuste à fase do programa (FUNDAÇÃO = fácil; CONSTRUÇÃO = moderado; PILOTO "
        + "AUTOMÁTICO = desafiador) e ao nível de cada pilar. Dê um pouco mais de atenção ao pilar mais fraco. "
        + `XP por dificuldade: 10 (trivial, ~2–5 min), 20 (fácil), 30 (moderado), 45 (exigente), `
        + `${high} (difícil). Use inteiros entre ${low} e ${high}.`,
      "- Seja variado e não repita as missões dos últimos dias.",
      "",
      "SUB-HABILIDADES (use o id):",
      skillCatalog(snap),
      "",
      "DADOS DA PESSOA:",
      userContext(snap),
    ];
    if (recent.length) lines.push(`Missões automáticas dos últimos dias (evite repetir): ${recent.join("; ")}.`);
    lines.push("", 'Responda SOMENTE com JSON: {"missions": [{"skill_id": <int>, "title": "<texto>", "xp": <int>}]}');
    return lines.join("\n");
  }

  function parsePlan(data, snap) {
    const skills = skillMap(snap);
    const items = data && !Array.isArray(data) && typeof data === "object" ? data.missions : data;
    if (!Array.isArray(items) || items.length !== skills.size) throw new AIError("Plano da IA incompleto.");
    const tasks = items.map(item => {
      if (!item || typeof item !== "object") throw new AIError("Plano da IA inválido.");
      const { skill_id: sid, title } = item;
      if (!isInt(sid) || !skills.has(sid) || typeof title !== "string"
          || title.trim().length < 5 || title.trim().length > D.MAX_TITLE) {
        throw new AIError("Plano da IA com missão inválida.");
      }
      return [sid, title.trim(), clamp(isInt(item.xp) ? item.xp : 25, A.PLAN_XP)];
    });
    const covered = new Set(tasks.map(([sid]) => sid));
    if (covered.size !== skills.size || [...skills.keys()].some(sid => !covered.has(sid)))
      throw new AIError("Plano da IA precisa cobrir cada sub-habilidade exatamente uma vez.");
    return tasks;
  }

  async function planToday(engine) {
    if (!engine.aiPlanPending()) return "skipped";
    const snap = engine.snapshot();
    const text = await ask(engine.geminiKey(), A.APP_CONTEXT,
      [{ role: "user", text: planPrompt(snap, engine.recentPlanTitles()) }], true);
    return engine.applyAiPlan(snap.date, parsePlan(parseJson(text), snap)) ? "applied" : "skipped";
  }

  // Runs the daily plan once in the background; the UI's next poll shows the new missions.
  let planning = false;
  let lastFailure = 0;
  function planInBackground(engine) {
    if (planning || Date.now() - lastFailure < PLAN_RETRY_MS || (root.navigator && root.navigator.onLine === false)) return;
    let pending = false;
    try { pending = engine.aiPlanPending(); } catch { pending = false; }
    if (!pending) return;
    planning = true;
    planToday(engine)
      .catch(error => {
        lastFailure = Date.now();
        console.warn("Plano do dia com IA indisponível:", error.message);
      })
      .finally(() => { planning = false; });
  }

  // ---- Task assistant: the user explains a task and the AI adds it already configured ----
  function taskPrompt(snap) {
    const customs = snap.missions.filter(m => !m.generated).map(m => `#${m.id} ${m.title}`).slice(0, 30);
    const lines = [
      A.APP_CONTEXT,
      "",
      "SEU PAPEL AGORA: assistente que ADICIONA tarefas ao app pela conversa. A pessoa explica a tarefa "
        + "com as palavras dela; você a transforma em missão diária configurada e o app salva na hora.",
      `Você já abriu a conversa dizendo: "${A.TASK_OPENING}"`,
      "Regras:",
      "- Se dá para entender a ação, CRIE já (não peça confirmação). Só faça UMA pergunta curta se for "
        + "impossível saber o que fazer (ex.: \"quero melhorar\" sem dizer em quê). Se faltar só a duração, "
        + "assuma algo razoável e diga que dá para ajustar.",
      `- Várias tarefas na mesma mensagem: crie cada uma (no máximo ${A.MAX_CHAT_TASKS}).`,
      "- Título: curto e acionável (até 90 caracteres, verbo no imperativo), mantendo os números ditos.",
      "- Sub-habilidade: a que MAIS se beneficia (use o id). Trabalho, estudo formal, organização ou "
        + "antiprocrastinação costumam ir para Adaptabilidade / Resiliência & Improviso, Inteligência ou "
        + "Comunicação, conforme o conteúdo. Algo inédito que a pessoa decidiu experimentar ou aprender vai "
        + `para Adaptabilidade / ${A.CHOICE_ONLY}.`,
      "- XP pela DIFICULDADE real (tempo, esforço, desconforto): 5–10 trivial (até 5 min); 15–25 fácil "
        + "(~15–30 min); 30–50 moderada (~1 h ou exige disciplina); 60–90 difícil (1–2 h, desconforto real); "
        + `100–${A.TASK_XP[1]} muito difícil (várias horas ou grande desafio).`,
      "- Para AJUSTAR uma tarefa que você já criou nesta conversa (as mensagens suas trazem \"#id\"), "
        + "devolva-a com o mesmo \"id\" e os novos valores. Nunca use ids de outras missões.",
      "- Segurança: nada perigoso, de restrição alimentar extrema ou ilegal; nesse caso, recuse com "
        + "gentileza e proponha uma alternativa saudável.",
      "- \"reply\": 1–2 frases curtas em português, motivadoras, dizendo o que foi adicionado e por quê "
        + "(pilar e XP), ou a pergunta. Sem markdown.",
      "",
      "SUB-HABILIDADES:",
      skillCatalog(snap),
      "",
      "DADOS DA PESSOA:",
      userContext(snap),
    ];
    if (customs.length) lines.push(`Missões fixas que ela já tem (não duplique): ${customs.join("; ")}.`);
    lines.push("", 'Responda SOMENTE com JSON: {"reply": "<texto>", "missions": [{"id": <int, só ao ajustar>, '
      + '"title": "<texto>", "skill_id": <int>, "xp": <int>}]} — "missions" vazio quando só perguntar.');
    return lines.join("\n");
  }

  async function taskChat(engine, messages) {
    const history = validateMessages(messages);
    const key = requireKey(engine);
    const snap = engine.snapshot();
    const skills = skillMap(snap);
    // Only missions this conversation created may be adjusted.
    const own = new Set(history.filter(m => m.role === "model")
      .flatMap(m => [...m.text.matchAll(CREATED_MARKER)].map(found => Number(found[1]))));
    let data = parseJson(await ask(key, taskPrompt(snap), history, true));
    if (Array.isArray(data)) data = { reply: "", missions: data };
    if (!data || typeof data !== "object") throw new AIError("A IA não entendeu. Tente explicar de outro jeito.");
    let reply = typeof data.reply === "string" ? data.reply : "";
    const items = Array.isArray(data.missions) ? data.missions : [];
    const saved = [];
    for (const item of items.slice(0, A.MAX_CHAT_TASKS)) {
      if (!item || typeof item !== "object") continue;
      const { skill_id: sid, title } = item;
      if (!isInt(sid) || !skills.has(sid) || typeof title !== "string" || !title.trim()) continue;
      const xp = clamp(isInt(item.xp) ? item.xp : 25, A.TASK_XP);
      const mid = isInt(item.id) && own.has(item.id) ? item.id : null;
      const clean = title.trim().slice(0, D.MAX_TITLE);
      let id;
      try {
        id = engine.saveMission(clean, sid, xp, mid);
      } catch (error) {
        if (mid === null) throw error;
        continue; // the adjusted mission no longer exists
      }
      const [pillar, skill] = skills.get(sid);
      saved.push({ id, title: clean, skill_id: sid, pillar, skill, xp, updated: mid !== null });
    }
    reply = reply.trim().slice(0, 600);
    if (!reply && !saved.length) throw new AIError("A IA não entendeu. Tente explicar de outro jeito.");
    if (!reply) reply = "Pronto, adicionei para você.";
    let memo = reply;
    if (saved.length) {
      memo += "\n" + saved.map(m => `${m.updated ? "Ajustada" : "Adicionada"} #${m.id}: ${m.title} `
        + `(${m.pillar} / ${m.skill}, +${m.xp} XP)`).join("; ");
    }
    return { reply, missions: saved, memo: memo.slice(0, A.MAX_MESSAGE) };
  }

  async function testKey(key) {
    const engine = root.NexusEngine;
    return ask(key || engine.geminiKey(), "Responda em português, em no máximo 5 palavras.",
      [{ role: "user", text: "Diga que a conexão funcionou." }]);
  }

  const NexusAI = {
    ask, parseJson, chat, analyzeFood, lookupBarcode, taskChat, planToday, planInBackground, testKey, planPrompt, parsePlan, AIError,
    setFetch(fn) { fetchImpl = fn; },
  };
  root.NexusAI = NexusAI;
  if (typeof module === "object" && module.exports) module.exports = NexusAI;
})(typeof self !== "undefined" ? self : globalThis);
