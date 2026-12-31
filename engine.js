/* NEXUS OS — local engine for the standalone iPhone app (no PC, no server).
 *
 * Port of database.py: same rules (XP, levels, 6/6 bonus, streak, daily reset, Hard Mode,
 * antisabotage lessons, focus mission, journal, quiz, coach) and the same JSON as the Flask
 * REST API, so the UI (templates/index.html) runs unchanged through NexusEngine.api().
 * State is a plain object mirroring the SQLite tables, persisted in localStorage.
 * Content (rotations, lessons, quiz…) comes from data.js, generated from daily_plan.py.
 */
(function (root) {
  "use strict";
  const D = root.NEXUS_DATA || (typeof require === "function" ? require("./data.js") : null);
  const STORAGE_KEY = "nexus-offline-db";
  const KEY_PATTERN = /^[A-Za-z0-9_\-.]{20,200}$/;
  const JOURNAL_MISSION_ID = -1;
  const COACH_MISSION_ID = -2;
  const PILLARS = D.TREE.map(([pillar]) => pillar);

  class MissionError extends Error {
    constructor(message, status = 400) {
      super(message);
      this.status = status;
    }
  }

  // ---- Dates as "YYYY-MM-DD" in local time; ordinal() matches Python's date.toordinal() ----
  const pad = n => String(n).padStart(2, "0");
  const localIso = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const utc = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  const ordinal = iso => Math.round(utc(iso) / 86400000) + 719163;
  const addDays = (iso, days) => new Date(utc(iso) + days * 86400000).toISOString().slice(0, 10);
  const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / 86400000);
  const isInt = value => typeof value === "number" && Number.isInteger(value);
  const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

  // ---- Content rules (daily_plan.py) ----
  const tasksFor = day => D.ROTATIONS.map((choices, offset) => choices[(ordinal(day) + offset) % choices.length]);
  const protocolLesson = done => [done % D.PROTOCOL.length + 1, D.PROTOCOL[done % D.PROTOCOL.length]];
  const cardFor = day => D.CARDS[ordinal(day) % D.CARDS.length];
  const promptFor = day => D.JOURNAL_PROMPTS[ordinal(day) % D.JOURNAL_PROMPTS.length];
  const phaseFor = programDay => (D.PHASES.find(([last]) => programDay <= last) || [0, "EXTENSÃO"])[1];
  const rankFor = level => D.RANKS.find(([minimum]) => level >= minimum)[1];

  function focusTask(day, pillar) {
    const slot = D.PILLAR_SLOTS[pillar];
    const choices = D.ROTATIONS[slot];
    return choices[(ordinal(day) + slot + 1) % choices.length];
  }

  function profileFor(answers) {
    const keys = answers.map((option, index) => D.QUIZ[index][1][option][1]);
    const count = key => keys.filter(k => k === key).length;
    // Ties go to the profile chosen first, as in Python's max() over dict.fromkeys().
    return keys.reduce((best, key) => (count(key) > count(best) ? key : best), keys[0]);
  }

  function freshState(day) {
    let id = 0;
    return {
      format: D.BACKUP_FORMAT, version: 1,
      skill: D.TREE.flatMap(([pillar, names]) => names.map(name => ({ id: ++id, pillar, name, xp: 0 }))),
      mission: [], next_mission_id: 1, completion: [], daily_bonus: [],
      skipped: [], calisthenics_completion: [], meals: [], nutrition_reward: [],
      nutrition_setting: { daily_limit: 2000 },
      progress: { last_active_date: day, streak: 0, lessons_done: 0, penalty_since: day },
      generated_day: [], protocol_day: [], focus_day: [], ai_plan_day: [], penalty: [],
      program: { start_date: day, hard_since: null, restarts: 0 },
      assessment: {}, journal: {}, profile: null, unlock: [], gemini_key: "",
    };
  }

  // Validates and normalizes a backup (from the PC export or from this app).
  function normalize(data) {
    const bad = () => { throw new MissionError("Arquivo inválido: não é um backup do NEXUS OS."); };
    const isDay = d => typeof d === "string" && ISO_DAY.test(d);
    if (!data || typeof data !== "object" || data.format !== D.BACKUP_FORMAT) bad();
    const days = list => (Array.isArray(list) && list.every(isDay) ? [...new Set(list)].sort() : bad());
    const skills = Array.isArray(data.skill) ? data.skill : bad();
    const expected = freshState("2000-01-01").skill;
    if (skills.length !== expected.length) bad();
    const skill = expected.map(item => {
      const found = skills.find(s => s && s.id === item.id);
      if (!found || found.pillar !== item.pillar || found.name !== item.name || !isInt(found.xp) || found.xp < 0) bad();
      return { ...item, xp: found.xp };
    });
    const mission = (Array.isArray(data.mission) ? data.mission : bad()).map(m => {
      if (!m || !isInt(m.id) || m.id < 1 || typeof m.title !== "string" || !isInt(m.skill_id)
          || m.skill_id < 1 || m.skill_id > skill.length || !isInt(m.xp)) bad();
      if (m.daily_date !== null && !isDay(m.daily_date)) bad();
      return { id: m.id, title: m.title.slice(0, D.MAX_TITLE), skill_id: m.skill_id, xp: m.xp,
               daily_date: m.daily_date, lesson: isInt(m.lesson) ? m.lesson : null, focus: !!m.focus, ai: !!m.ai };
    });
    const completion = (Array.isArray(data.completion) ? data.completion : bad()).map(c => {
      if (!c || !isDay(c.day) || !isInt(c.mission_id) || !PILLARS.includes(c.pillar) || !isInt(c.xp)) bad();
      return { day: c.day, mission_id: c.mission_id, pillar: c.pillar, xp: c.xp };
    });
    const p = data.progress || bad();
    const g = data.program || bad();
    if (!isDay(p.last_active_date) || !isInt(p.streak) || !isInt(p.lessons_done) || !isDay(g.start_date)
        || !(g.hard_since === null || isDay(g.hard_since)) || !isInt(g.restarts)) bad();
    const assessment = {};
    for (const [pillar, score] of Object.entries(data.assessment || {})) {
      if (!PILLARS.includes(pillar) || !isInt(score) || score < 1 || score > 5) bad();
      assessment[pillar] = score;
    }
    const journal = {};
    for (const [day, text] of Object.entries(data.journal || {})) {
      if (!isDay(day) || typeof text !== "string") bad();
      journal[day] = text.slice(0, D.MAX_JOURNAL);
    }
    const profile = data.profile && typeof data.profile.key === "string" && D.PROFILES[data.profile.key]
      ? { key: data.profile.key, day: String(data.profile.day || "") } : null;
    const unlock = (Array.isArray(data.unlock) ? data.unlock : []).filter(u => u && isInt(u.id) && isDay(u.day)
      && ["task", "part", "step"].every(f => typeof u[f] === "string"))
      .map(u => ({ id: u.id, day: u.day, task: u.task, part: u.part, step: u.step }));
    const maxId = Math.max(0, ...mission.map(m => m.id));
    const skipped = (Array.isArray(data.skipped) ? data.skipped : []).filter(x => x && isDay(x.day)
      && isInt(x.mission_id)).map(x => ({ day: x.day, mission_id: x.mission_id }));
    const calisthenicsCompletion = (Array.isArray(data.calisthenics_completion)
      ? data.calisthenics_completion : []).filter(x => x && isDay(x.day) && typeof x.exercise_id === "string")
      .map(x => ({ day: x.day, exercise_id: x.exercise_id }));
    const penalty = (Array.isArray(data.penalty) ? data.penalty : []).filter(x => x && isDay(x.applied_on)
      && isDay(x.day) && typeof x.title === "string" && ["missed", "absent"].includes(x.kind)
      && isInt(x.skill_id) && isInt(x.xp))
      .map(x => ({ applied_on: x.applied_on, day: x.day, title: x.title, kind: x.kind, skill_id: x.skill_id, xp: x.xp }));
    const key = typeof data.gemini_key === "string" && KEY_PATTERN.test(data.gemini_key.trim())
      ? data.gemini_key.trim() : "";
    return {
      format: D.BACKUP_FORMAT, version: 1, skill, mission,
      next_mission_id: Math.max(isInt(data.next_mission_id) ? data.next_mission_id : 1, maxId + 1),
      completion, skipped, calisthenics_completion: calisthenicsCompletion, daily_bonus: days(data.daily_bonus || []),
      meals: Array.isArray(data.meals) ? data.meals : [],
      nutrition_reward: Array.isArray(data.nutrition_reward) ? data.nutrition_reward : [],
      nutrition_setting: { daily_limit: Number.isInteger(data.nutrition_setting?.daily_limit)
        && data.nutrition_setting.daily_limit >= 500 ? data.nutrition_setting.daily_limit : 2000 },
      // Older backups have no penalty_since: penalties then start at the next rollover.
      progress: { last_active_date: p.last_active_date, streak: p.streak, lessons_done: p.lessons_done,
                  penalty_since: isDay(p.penalty_since) ? p.penalty_since : null },
      generated_day: days(data.generated_day || []), protocol_day: days(data.protocol_day || []),
      focus_day: days(data.focus_day || []), ai_plan_day: days(data.ai_plan_day || []), penalty,
      program: { start_date: g.start_date, hard_since: g.hard_since, restarts: g.restarts },
      assessment, journal, profile, unlock, gemini_key: key,
    };
  }

  function create({ storage = root.localStorage, today = () => localIso(new Date()) } = {}) {
    let state = null;

    function load() {
      if (state) return state;
      let raw = null;
      try { raw = storage ? storage.getItem(STORAGE_KEY) : null; } catch { raw = null; }
      if (raw) {
        try {
          state = normalize(JSON.parse(raw));
          const untouched = state.skill.every(item => item.xp === 0)
            && state.completion.length === 0 && state.daily_bonus.length === 0
            && state.meals.length === 0 && !state.profile;
          if (untouched && D.INITIAL_BACKUP) state = normalize(D.INITIAL_BACKUP);
        } catch { state = null; }
      }
      if (state) return state;
      if (D.INITIAL_BACKUP) {
        try { state = normalize(D.INITIAL_BACKUP); } catch { state = null; }
      }
      return state || (state = freshState(today()));
    }

    function persist(next) {
      try {
        if (storage) storage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        throw new MissionError("Sem espaço para salvar no iPhone. Exporte um backup e libere espaço.", 507);
      }
    }

    // Like a SQLite transaction: work on a copy and keep it only if fn() succeeds.
    function tx(fn) {
      const draft = JSON.parse(JSON.stringify(load()));
      const result = fn(draft);
      persist(draft);
      state = draft;
      return result;
    }

    const skillId = (s, [pillar, name]) => s.skill.find(k => k.pillar === pillar && k.name === name).id;
    const mark = (list, day) => (list.includes(day) ? false : (list.push(day), true));
    const completed = (s, day, id) => s.completion.some(c => c.day === day && c.mission_id === id);
    const skipped = (s, day, id) => s.skipped.some(c => c.day === day && c.mission_id === id);

    function insertMission(s, title, skill_id, xp, daily_date = null, extra = {}) {
      const mission = { id: s.next_mission_id++, title, skill_id, xp, daily_date,
                        lesson: null, focus: false, ai: false, ...extra };
      s.mission.push(mission);
      return mission.id;
    }

    function focusPillar(s) {
      if (PILLARS.some(p => !(p in s.assessment))) return null;
      return PILLARS.reduce((low, p) => (s.assessment[p] < s.assessment[low] ? p : low), PILLARS[0]);
    }

    function applyHardMode(s, lastActive, day, previous) {
      if (s.program.hard_since === null) return;
      const first = [s.program.start_date, s.program.hard_since, lastActive].sort()[2];
      if (first > previous) return;
      const span = daysBetween(first, previous) + 1;
      const met = s.daily_bonus.filter(d => d >= first && d <= previous).length;
      if (met < span) {
        s.program.start_date = day;
        s.program.restarts += 1;
      }
    }

    // database.py: _apply_penalties — full XP per unfinished task, ABSENT_PENALTY per pillar per absent day.
    function applyPenalties(s, lastActive, day) {
      const since = s.progress.penalty_since;
      if (since === null || lastActive >= day) return;
      const take = (failed, title, kind, skill_id, xp) => {
        const skill = s.skill.find(k => k.id === skill_id);
        const lost = Math.min(skill.xp, xp);
        skill.xp -= lost;
        s.penalty.push({ applied_on: day, day: failed, title, kind, skill_id, xp: lost });
      };
      if (lastActive >= since) {
        s.mission.filter(m => (m.daily_date === lastActive || m.daily_date === null)
            && !completed(s, lastActive, m.id) && !skipped(s, lastActive, m.id))
          .sort((a, b) => a.id - b.id)
          .forEach(m => take(lastActive, m.title, "missed", m.skill_id, m.xp));
      }
      for (let absent = [addDays(lastActive, 1), since].sort()[1]; absent < day; absent = addDays(absent, 1)) {
        for (const pillar of PILLARS) {
          const top = s.skill.filter(k => k.pillar === pillar).reduce((a, b) => (b.xp > a.xp ? b : a));
          take(absent, `Dia sem abrir o app · ${pillar}`, "absent", top.id, D.ABSENT_PENALTY);
        }
      }
    }

    // Daily reset + today's automatic missions (database.py: _prepare_today).
    function prepareToday(s) {
      const day = today();
      const previous = addDays(day, -1);
      const last = s.progress.last_active_date;
      if (s.progress.penalty_since === null) s.progress.penalty_since = day;
      if (last !== day) {
        settleNutritionDay(s, last);
        const keep = last === previous && s.daily_bonus.includes(previous);
        applyPenalties(s, last, day);
        s.progress.last_active_date = day;
        if (!keep) s.progress.streak = 0;
        applyHardMode(s, last, day, previous);
      }

      function settleNutritionDay(s, day) {
        if (s.nutrition_reward.some(x => x.day === day)) return;
        const meals = s.meals.filter(x => x.day === day);
        if (!meals.length) return;
        const consumed = meals.reduce((total, meal) => total + meal.total_kcal, 0);
        const limit = s.nutrition_setting.daily_limit;
        const completed = consumed <= limit;
        const skill = s.skill.find(x => x.pillar === "Saúde" && x.name === "Nutrição");
        const delta = completed ? 30 : -Math.min(100, skill.xp);
        skill.xp += delta;
        s.nutrition_reward.push({ day, consumed, limit_kcal: limit, xp_delta: delta, completed });
      }
      if (mark(s.generated_day, day)) {
        for (const [pillar, name, title] of tasksFor(day)) {
          insertMission(s, title, skillId(s, [pillar, name]), D.DAILY_MISSION_XP, day);
        }
      }
      if (mark(s.protocol_day, day)) {
        const [lesson, [pillar, name, title]] = protocolLesson(s.progress.lessons_done);
        insertMission(s, title, skillId(s, [pillar, name]), D.DAILY_MISSION_XP, day, { lesson });
      }
      const focus = focusPillar(s);
      if (focus !== null && mark(s.focus_day, day)) {
        const [pillar, name, title] = focusTask(day, focus);
        insertMission(s, title, skillId(s, [pillar, name]), D.DAILY_MISSION_XP, day, { focus: true });
      }
      return day;
    }

    function award(s, day, missionId, pillar, skill_id, xp) {
      if (completed(s, day, missionId)) return false;
      s.completion.push({ day, mission_id: missionId, pillar, xp });
      s.skill.find(k => k.id === skill_id).xp += xp;
      const active = new Set(s.completion.filter(c => c.day === day).map(c => c.pillar));
      if (active.size === PILLARS.length && mark(s.daily_bonus, day)) s.progress.streak += 1;
      return true;
    }

    function snapshot() {
      return tx(s => {
        const day = prepareToday(s);
        const active = new Set(s.completion.filter(c => c.day === day).map(c => c.pillar));
        const pillars = D.TREE.map(([name]) => {
          const skills = s.skill.filter(k => k.pillar === name)
            .map(k => ({ id: k.id, name: k.name, xp: k.xp, level: Math.min(D.MAX_LEVEL, 1 + Math.floor(k.xp / 100)) }));
          return { name, active: active.has(name), level: skills.reduce((t, k) => t + k.level, 0) / skills.length,
                   skills };
        });
        const byId = new Map(s.skill.map(k => [k.id, k]));
        const order = m => [m.lesson === null ? 1 : 0, m.focus ? 0 : 1, m.daily_date === null ? 1 : 0, m.id];
        const missions = s.mission.filter(m => m.daily_date === null || m.daily_date === day)
          .sort((a, b) => {
            const x = order(a);
            const y = order(b);
            for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
            return 0;
          })
          .map(m => ({ id: m.id, title: m.title, skill_id: m.skill_id, skill: byId.get(m.skill_id).name,
                       pillar: byId.get(m.skill_id).pillar, xp: m.xp, completed: completed(s, day, m.id),
                       generated: m.daily_date !== null, lesson: m.lesson, focus: m.focus, ai: m.ai,
                       skipped: skipped(s, day, m.id) }));
        const bonus = s.daily_bonus.length;
        const done = s.progress.lessons_done;
        const total = D.PROTOCOL.length;
        const programDay = daysBetween(s.program.start_date, day) + 1;
        const history = s.daily_bonus.filter(d => d >= s.program.start_date).sort();
        const totalXp = s.skill.reduce((t, k) => t + k.xp, 0) + bonus * D.DAILY_BONUS;
        const heroLevel = Math.min(D.MAX_LEVEL, 1 + Math.floor(totalXp / D.HERO_XP_PER_LEVEL));
        const focus = focusPillar(s);
        const top = focus === null ? 0 : Math.max(...PILLARS.map(p => s.assessment[p]));
        let profile = null;
        if (s.profile && D.PROFILES[s.profile.key]) {
          const [name, summary, strategy, tip] = D.PROFILES[s.profile.key];
          profile = { key: s.profile.key, name, summary, strategy, tip };
        }
        const unlocks = s.unlock.filter(u => u.day === day);
        const charged = s.penalty.filter(x => x.applied_on === day);
        const monday = addDays(day, -((new Date(`${day}T12:00:00`).getDay() + 6) % 7));
        const calDone = new Set(s.calisthenics_completion.map(x => `${x.day}:${x.exercise_id}`));
        const calDays = D.WORKOUTS.map(w => {
          const date = addDays(monday, w.key);
          return { ...w, date, exercises: w.exercises.map(e => ({ ...e,
            completed: calDone.has(`${date}:${e.id}`) })) };
        });
        const calCompleted = calDays.reduce((n, w) => n + w.exercises.filter(e => e.completed).length, 0);
        const calTotal = calDays.reduce((n, w) => n + w.exercises.length, 0);
        const meals = s.meals.filter(m => m.day === day);
        const consumed = meals.reduce((total, m) => total + m.total_kcal, 0);
        const limit = s.nutrition_setting.daily_limit;
        const settled = Object.fromEntries(s.nutrition_reward.map(x => [x.day, x]));
        const mealTotals = Object.entries(s.meals.reduce((all, meal) => {
          all[meal.day] = (all[meal.day] || 0) + meal.total_kcal; return all;
        }, {})).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 31)
          .map(([mealDay, kcal]) => ({ day: mealDay, consumed: kcal, completed: kcal <= limit,
            xp_delta: settled[mealDay]?.xp_delta || 0, settled: !!settled[mealDay] }));
        return {
          date: day, active_pillars: active.size, synchronized: active.size === PILLARS.length,
          streak: s.progress.streak, bonus_xp: bonus * D.DAILY_BONUS, pillars, missions,
          protocol: { lesson: protocolLesson(done)[0], done: done % total, total, cycle: Math.floor(done / total) + 1 },
          program: { day: programDay, length: D.PROGRAM_LENGTH, phase: phaseFor(programDay), fulfilled: history.length,
                     hard_mode: s.program.hard_since !== null, restarts: s.program.restarts,
                     start_date: s.program.start_date, history },
          hero: { xp: totalXp, level: heroLevel, rank: rankFor(heroLevel),
                  next_level_xp: heroLevel * D.HERO_XP_PER_LEVEL },
          assessment: { scores: focus ? Object.fromEntries(PILLARS.map(p => [p, s.assessment[p]])) : {}, focus,
                        strengths: focus === null ? [] : PILLARS.filter(p => s.assessment[p] === top) },
          journal: { text: s.journal[day] || "", prompt: promptFor(day),
                     rewarded: completed(s, day, JOURNAL_MISSION_ID) },
          card: cardFor(day), profile,
          coach: { step: unlocks.length ? unlocks.reduce((a, b) => (b.id > a.id ? b : a)).step : "",
                   rewarded: completed(s, day, COACH_MISSION_ID) },
          calisthenics: { week_start: monday, total: calTotal, completed: calCompleted,
                          progress: calTotal ? calCompleted / calTotal : 0, days: calDays },
          nutrition: { limit, consumed, remaining: limit - consumed, over: Math.max(0, consumed - limit),
                       meals, history: mealTotals },
          penalty: { xp: charged.reduce((t, x) => t + x.xp, 0), missed: charged.filter(x => x.kind === "missed").length,
                     absent_days: new Set(charged.filter(x => x.kind === "absent").map(x => x.day)).size,
                     items: charged.slice(0, D.MAX_PENALTY_ITEMS)
                       .map(x => ({ day: x.day, title: x.title, kind: x.kind, xp: x.xp })) },
          ai_enabled: !!s.gemini_key,
        };
      });
    }

    function validateMissionId(value) {
      if (!isInt(value) || value < 1) throw new MissionError("Informe um identificador de missão válido.");
      return value;
    }

    function saveMission(title, skill_id, xp, missionId = null) {
      if (missionId !== null) validateMissionId(missionId);
      if (typeof title !== "string" || title.trim().length < 1 || title.trim().length > D.MAX_TITLE) {
        throw new MissionError(`Informe um título de 1 a ${D.MAX_TITLE} caracteres.`);
      }
      if (!isInt(skill_id) || skill_id < 1 || skill_id > load().skill.length) {
        throw new MissionError("Selecione uma sub-habilidade válida.");
      }
      if (!isInt(xp) || xp < 1 || xp > D.MAX_XP) throw new MissionError(`Informe um XP inteiro de 1 a ${D.MAX_XP}.`);
      return tx(s => {
        prepareToday(s);
        if (missionId === null) return insertMission(s, title.trim(), skill_id, xp);
        const mission = s.mission.find(m => m.id === missionId);
        if (!mission || ![null, today()].includes(mission.daily_date)) {
          throw new MissionError("Missão não encontrada.", 404);
        }
        if (mission.daily_date !== null) {
          throw new MissionError("Missões automáticas não podem ser editadas. Você pode dispensá-las hoje.", 409);
        }
        Object.assign(mission, { title: title.trim(), skill_id, xp });
        return missionId;
      });
    }

    function deleteMission(missionId) {
      validateMissionId(missionId);
      tx(s => {
        prepareToday(s);
        const index = s.mission.findIndex(m => m.id === missionId && [null, today()].includes(m.daily_date));
        if (index < 0) throw new MissionError("Missão não encontrada.", 404);
        s.mission.splice(index, 1);
      });
    }

    function complete(missionId) {
      validateMissionId(missionId);
      return tx(s => {
        const day = prepareToday(s);
        const mission = s.mission.find(m => m.id === missionId && (m.daily_date === null || m.daily_date === day));
        if (!mission) throw new MissionError("Missão não encontrada.", 404);
        if (skipped(s, day, missionId)) return false;
        const pillar = s.skill.find(k => k.id === mission.skill_id).pillar;
        if (!award(s, day, missionId, pillar, mission.skill_id, mission.xp)) return false;
        if (mission.lesson !== null) s.progress.lessons_done += 1;
        return true;
      });
    }

    function skipMission(missionId) {
      validateMissionId(missionId);
      return tx(s => {
        const day = prepareToday(s);
        const mission = s.mission.find(m => m.id === missionId && (m.daily_date === null || m.daily_date === day));
        if (!mission) throw new MissionError("Missão não encontrada.", 404);
        if (completed(s, day, missionId)) throw new MissionError("Uma missão concluída não pode ser pulada.", 409);
        if (skipped(s, day, missionId)) return false;
        s.skipped.push({ day, mission_id: missionId });
        return true;
      });
    }

    function toggleCalisthenics(day, exerciseId) {
      if (typeof day !== "string" || typeof exerciseId !== "string") {
        throw new MissionError("Exercício de calistenia inválido.");
      }
      return tx(s => {
        prepareToday(s);
        const planned = D.WORKOUTS.find(w => w.exercises.some(e => e.id === exerciseId));
        const monday = addDays(today(), -((new Date(`${today()}T12:00:00`).getDay() + 6) % 7));
        if (!planned || day !== addDays(monday, planned.key))
          throw new MissionError("Este exercício não pertence ao dia informado.", 409);
        const index = s.calisthenics_completion.findIndex(x => x.day === day && x.exercise_id === exerciseId);
        if (index >= 0) { s.calisthenics_completion.splice(index, 1); return false; }
        s.calisthenics_completion.push({ day, exercise_id: exerciseId });
        return true;
      });
    }

    function setCalorieLimit(value) {
      if (!isInt(value) || value < 500 || value > 10000) throw new MissionError("Limite diário inválido.");
      tx(s => { s.nutrition_setting.daily_limit = value; });
    }

    function saveMeal(items, mealType = "snacks") {
      if (!Array.isArray(items) || !items.length || items.some(item => !item || typeof item.name !== "string"
          || typeof item.amount !== "string" || !isInt(item.kcal) || item.kcal < 0 || item.kcal > 20000)) {
        throw new MissionError("Revise os alimentos antes de salvar.");
      }
      return tx(s => {
        const day = prepareToday(s);
        const id = Math.max(0, ...s.meals.map(m => m.id || 0)) + 1;
        if (!["breakfast", "lunch", "dinner", "snacks"].includes(mealType))
          throw new MissionError("Selecione uma refeição válida.");
        const meal = { id, day, meal_type: mealType, created_at: `${day}T${new Date().toTimeString().slice(0, 5)}`,
          items: items.map(item => ({ ...item, name: item.name.slice(0, 120), amount: item.amount.slice(0, 80) })),
          total_kcal: items.reduce((total, item) => total + item.kcal, 0) };
        s.meals.push(meal);
        return id;
      });
    }

    function saveJournal(text) {
      if (typeof text !== "string" || text.length > D.MAX_JOURNAL) {
        throw new MissionError(`O diário aceita até ${D.MAX_JOURNAL} caracteres.`);
      }
      const clean = text.trim();
      return tx(s => {
        const day = prepareToday(s);
        s.journal[day] = clean;
        if (!clean) return false;
        return award(s, day, JOURNAL_MISSION_ID, D.JOURNAL_SKILL[0], skillId(s, D.JOURNAL_SKILL), D.JOURNAL_XP);
      });
    }

    function saveAssessment(scores) {
      if (!scores || typeof scores !== "object" || Array.isArray(scores)
          || Object.keys(scores).length !== PILLARS.length || PILLARS.some(p => !(p in scores))
          || Object.values(scores).some(v => !isInt(v) || v < 1 || v > 5)) {
        throw new MissionError("Avalie os 6 pilares com notas inteiras de 1 a 5.");
      }
      tx(s => {
        const day = prepareToday(s);
        Object.assign(s.assessment, scores);
        // Swap today's pending focus mission so the new weakest pillar applies immediately.
        s.mission = s.mission.filter(m => !(m.daily_date === day && m.focus && !completed(s, day, m.id)));
        if (!s.mission.some(m => m.daily_date === day && m.focus)) s.focus_day = s.focus_day.filter(d => d !== day);
        prepareToday(s);
      });
    }

    function saveProfile(answers) {
      if (!Array.isArray(answers) || answers.length !== D.QUIZ.length
          || answers.some((a, i) => !isInt(a) || a < 0 || a >= D.QUIZ[i][1].length)) {
        throw new MissionError(`Responda às ${D.QUIZ.length} perguntas do quiz.`);
      }
      const key = profileFor(answers);
      tx(s => { s.profile = { key, day: prepareToday(s) }; });
      return key;
    }

    function saveUnlock(task, part, step) {
      const fields = [task, part, step];
      if (fields.some(f => typeof f !== "string" || f.trim().length < 1 || f.trim().length > D.MAX_COACH)) {
        throw new MissionError(`Preencha as 3 respostas do coach (até ${D.MAX_COACH} caracteres cada).`);
      }
      const [t, p, st] = fields.map(f => f.trim());
      return tx(s => {
        const day = prepareToday(s);
        s.unlock.push({ id: Math.max(0, ...s.unlock.map(u => u.id)) + 1, day, task: t, part: p, step: st });
        return award(s, day, COACH_MISSION_ID, D.COACH_SKILL[0], skillId(s, D.COACH_SKILL), D.COACH_XP);
      });
    }

    function setHardMode(enabled) {
      if (typeof enabled !== "boolean") throw new MissionError("Informe hard_mode como verdadeiro ou falso.");
      tx(s => {
        prepareToday(s);
        // Starts tomorrow so enabling it late in the day can't cost the program.
        s.program.hard_since = enabled ? (s.program.hard_since ?? addDays(today(), 1)) : null;
      });
    }

    function geminiKey() { return load().gemini_key; }

    function setGeminiKey(value) {
      const key = typeof value === "string" ? value.trim() : null;
      if (key === null || (key && !KEY_PATTERN.test(key))) {
        throw new MissionError("Chave do Gemini inválida. Copie a chave completa do Google AI Studio.");
      }
      tx(s => { s.gemini_key = key; });
    }

    function aiPlanPending() {
      return tx(s => {
        const day = prepareToday(s);
        return !!s.gemini_key && !s.ai_plan_day.includes(day);
      });
    }

    function recentPlanTitles(days = 3) {
      const day = today();
      const since = addDays(day, -days);
      return load().mission
        .filter(m => m.daily_date !== null && m.daily_date >= since && m.daily_date < day && m.lesson === null && !m.focus)
        .sort((a, b) => (a.daily_date === b.daily_date ? a.id - b.id : a.daily_date < b.daily_date ? 1 : -1))
        .slice(0, 30).map(m => m.title);
    }

    // Swaps today's untouched rule-based plan for the AI plan, at most once per day.
    function applyAiPlan(day, tasks) {
      const count = load().skill.length;
      if (!Array.isArray(tasks) || tasks.length !== count
          || new Set(tasks.map(task => task[0])).size !== count
          || tasks.some(([sid, title, xp]) => !isInt(sid) || sid < 1
          || sid > count || typeof title !== "string" || title.length < 1 || title.length > D.MAX_TITLE
          || !isInt(xp) || xp < 1 || xp > D.MAX_XP)) {
        throw new MissionError("Plano da IA inválido.");
      }
      return tx(s => {
        if (prepareToday(s) !== day || !mark(s.ai_plan_day, day)) return false;
        const plan = s.mission.filter(m => m.daily_date === day && m.lesson === null && !m.focus && !m.ai);
        if (plan.length !== D.ROTATIONS.length || plan.some(m => completed(s, day, m.id))) return false;
        const removed = new Set(plan.map(m => m.id));
        s.mission = s.mission.filter(m => !removed.has(m.id));
        for (const [sid, title, xp] of tasks) insertMission(s, title, sid, xp, day, { ai: true });
        return true;
      });
    }

    function exportBackup() {
      return { ...JSON.parse(JSON.stringify(load())), exported_on: today() };
    }

    function describeBackup(data) {
      const s = normalize(data);
      const xp = s.skill.reduce((t, k) => t + k.xp, 0) + s.daily_bonus.length * D.DAILY_BONUS;
      const from = typeof data.exported_on !== "string" ? ""
        : ` de ${data.exported_on.split("-").reverse().join("/")}`;
      return `o backup${from} (${xp} XP, sequência ${s.progress.streak}, ${s.daily_bonus.length} dias 6/6`
        + `${s.gemini_key ? ", com a chave da IA" : ""})`;
    }

    function importBackup(data) {
      const next = normalize(data);
      persist(next);
      state = next;
    }

    // ---- Same routes and JSON as server.py ----
    const body = data => {
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new MissionError("Envie um objeto JSON válido.");
      return data;
    };
    const clone = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

    async function route(path, method, data) {
      const ai = root.NexusAI;
      const key = `${method} ${path}`;
      const missionPath = /^\/api\/missions\/(\d{1,15})$/.exec(path);
      if (key === "GET /api/status") {
        const snap = snapshot();
        if (ai && snap.ai_enabled) setTimeout(() => ai.planInBackground(engine), 1500);
        return snap;
      }
      if (key === "GET /api/missions") return snapshot().missions;
      if (key === "POST /api/missions") {
        const b = body(data);
        return { id: saveMission(b.title, b.skill_id, b.xp) };
      }
      if (missionPath && method === "PUT") {
        const b = body(data);
        saveMission(b.title, b.skill_id, b.xp, Number(missionPath[1]));
        return null;
      }
      if (missionPath && method === "DELETE") {
        deleteMission(Number(missionPath[1]));
        return null;
      }
      if (key === "POST /api/complete") return { applied: complete(validateMissionId(body(data).mission_id)) };
      if (key === "POST /api/skip") return { applied: skipMission(validateMissionId(body(data).mission_id)) };
      if (key === "POST /api/calisthenics/toggle") {
        const b = body(data);
        return { completed: toggleCalisthenics(b.day, b.exercise_id) };
      }
      if (key === "PUT /api/nutrition/limit") { setCalorieLimit(body(data).limit); return null; }
      if (key === "POST /api/nutrition/meals") {
        const b = body(data); return { id: saveMeal(b.items, b.meal_type || "snacks") };
      }
      if (/^GET \/api\/nutrition\/barcode\/[0-9]+$/.test(key)) {
        if (!ai) throw new MissionError("Consulta de código indisponível.", 503);
        return ai.lookupBarcode(path.split("/").pop());
      }
      if (key === "PUT /api/journal") return { applied: saveJournal(body(data).text) };
      if (key === "PUT /api/assessment") { saveAssessment(body(data).scores); return null; }
      if (key === "PUT /api/program") { setHardMode(body(data).hard_mode); return null; }
      if (key === "GET /api/quiz") {
        return { questions: D.QUIZ.map(([text, options]) => ({ text, options: options.map(([label]) => label) })),
                 session: D.SESSION_STEPS.map(([name, minutes]) => ({ name, minutes })) };
      }
      if (key === "PUT /api/profile") return { key: saveProfile(body(data).answers) };
      if (key === "POST /api/coach") {
        const b = body(data);
        return { applied: saveUnlock(b.task, b.part, b.step) };
      }
      if (key === "POST /api/coach/chat") return ai.chat(engine, body(data).messages);
      if (key === "POST /api/missions/chat") return ai.taskChat(engine, body(data).messages);
      if (key === "GET /api/export") return exportBackup();
      throw new MissionError("Recurso não encontrado.", 404);
    }

    async function api(path, method = "GET", data) {
      try {
        return clone(await route(path, method, data));
      } catch (error) {
        if (error && error.status) throw error;
        console.error(error);
        throw new MissionError("Falha interna do app. Tente de novo.", 500);
      }
    }

    const engine = {
      api, snapshot, saveMission, deleteMission, complete, saveJournal, saveAssessment, saveProfile,
      saveUnlock, setHardMode, skipMission, toggleCalisthenics, setCalorieLimit, saveMeal, geminiKey, setGeminiKey, aiPlanPending, recentPlanTitles, applyAiPlan,
      exportBackup, describeBackup, importBackup, today,
    };
    return engine;
  }

  const exported = { create, MissionError, ordinal, addDays };
  if (typeof module === "object" && module.exports) module.exports = exported;
  root.NexusEngineFactory = exported; // tests create engines with a fixed date and storage
  if (root.NEXUS_DATA && root.localStorage && !root.NexusEngine) root.NexusEngine = create();
})(typeof self !== "undefined" ? self : globalThis);
