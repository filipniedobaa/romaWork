// ---------------------------------------------------------------------------
// Hlavní logika rozvrhu.
// Všechna data jdou přes "provider" – jediné místo, které mluví s databází
// (Supabase). Zbytek souboru o databázi neví a pracuje jen s objekty.
// Společné pomůcky ($, db, escapeHtml, showToast…) jsou ve spolecne.js.
// ---------------------------------------------------------------------------

// Začátek dne a začátek dne následujícího – hranice, mezi kterými se den čte.
function dayBounds(date) {
  const start = new Date(date); start.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(end.getDate() + 1);
  return [start, end];
}
// Řádky z pohledu lesson_details: ISO řetězce na Date, zbytek appky počítá s Date.
function withDates(rows) {
  return rows.map((l) => ({ ...l, starts_at: new Date(l.starts_at), ends_at: new Date(l.ends_at) }));
}
function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}
// Nové id (UUID v4) pro záznam, který se zakládá v dávce – viz insertLessons.
function newId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}

// ---------- Data provider: SUPABASE ----------
const SupabaseProvider = {
  async getRooms() {
    const { data, error } = await db().from("rooms").select("*").order("sort");
    if (error) throw error;
    return data;
  },
  async getLessons(date) {
    const [start, end] = dayBounds(date);
    return this.getLessonsRange(start, end);
  },
  // Víc dní naráz, souběžně. Schválně stejný dotaz na každý den, ne jeden na
  // celé období: odpověď má strop 1000 řádků a den se do něj vejde vždycky.
  async getLessonsOfDays(dates) {
    return Promise.all(dates.map((d) => this.getLessons(d)));
  },
  // Celý rozsah jedním dotazem – export měsíce by jinak poslal 31 requestů
  // za sebou a appka by při něm viditelně stála.
  async getLessonsRange(start, end) {
    const { data, error } = await db()
      .from("lesson_details")
      .select("*")
      .gte("starts_at", start.toISOString())
      .lt("starts_at", end.toISOString())
      .order("starts_at");
    if (error) throw error;
    return withDates(data);
  },
  // Záznamy jednoho stolu v rozsahu (od–do včetně) – další termíny téže série.
  async getRoomLessons(roomId, start, end) {
    let q = db().from("lesson_details").select("*")
      .gte("starts_at", start.toISOString())
      .lte("starts_at", end.toISOString());
    q = roomId ? q.eq("room_id", roomId) : q.is("room_id", null);
    const { data, error } = await q.order("starts_at");
    if (error) throw error;
    return withDates(data);
  },
  async setRoomColor(id, color) {
    const { error } = await db().from("rooms").update({ color }).eq("id", id);
    if (error) throw error;
  },
  // Částečná úprava (lektor): jen sloupce v tabulce lessons.
  async updateLessonFields(id, fields) {
    const { error } = await db().from("lessons").update(fields).eq("id", id);
    if (error) throw error;
  },
  // Stejná změna u víc lekcí jedním požadavkem. Id jdou v adrese, proto po
  // dávkách – dlouhou adresu by server odmítl.
  async updateLessons(ids, fields) {
    for (const part of chunks(ids, 80)) {
      const { error } = await db().from("lessons").update(fields).in("id", part);
      if (error) throw error;
    }
  },
  // Najde lektora podle jména, nebo ho založí. Vrátí id. `cache` (Map) si
  // výsledek pamatuje po dobu jedné hromadné akce, ať se na stejné jméno
  // neptáme u každého termínu znovu.
  async _resolveLector(name, cache) {
    if (!name) return null;
    const key = "L:" + name;
    if (cache && cache.has(key)) return cache.get(key);
    const c = db();
    const { data } = await c.from("lectors").select("id").eq("name", name).limit(1);
    let id = data && data.length ? data[0].id : null;
    if (!id) {
      const { data: ins, error } = await c.from("lectors").insert({ name }).select("id").single();
      if (error) throw error;
      id = ins.id;
    }
    if (cache) cache.set(key, id);
    return id;
  },
  async getStudents() {
    const { data, error } = await db().from("students")
      .select("id, name, phone, grade, category, payment_method, status").order("name");
    if (error) throw error;
    return data;
  },
  // Najde klienta podle jména, nebo ho založí. `fields` jsou údaje z rozvrhu
  // (kategorie, třída, telefon, platba) – propíšou se rovnou do kartotéky.
  async _resolveStudent(name, fields, cache) {
    if (!name) return null;
    const key = "S:" + name;
    if (cache && cache.has(key)) return cache.get(key);
    const c = db();
    // Nejdřív přesná shoda, pak bez ohledu na velká/malá písmena – „novák jan"
    // musí najít kartu „Novák Jan", ne založit druhou (dvojí karty dělily
    // platby a odučené hodiny mezi dvě karty). Databáze stejné jméno podruhé
    // ani nepustí (students_name_uidx).
    const find = async () => {
      let { data } = await c.from("students").select("id").eq("name", name).limit(1);
      if (data && data.length) return data[0].id;
      ({ data } = await c.from("students").select("id")
        .ilike("name", name.trim().replace(/[\\%_]/g, (ch) => "\\" + ch)).limit(1));
      return data && data.length ? data[0].id : null;
    };
    let id = await find();
    if (!id) {
      const { data: ins, error } = await c.from("students")
        .insert(Object.assign({ name: name.trim(), status: "active" }, fields || {})).select("id").single();
      // Mezitím ji založil někdo jiný (nebo se liší jen mezerami) – vezme se ta.
      if (error && error.code === "23505") id = await find();
      else if (error) throw error;
      else id = ins.id;
      if (!id) throw new Error("Klienta „" + name + "“ se nepodařilo najít ani založit.");
    }
    if (cache) cache.set(key, id);
    return id;
  },
  // Před velkou dávkou (kopie týdne, vložení) načte jména všech lektorů
  // a klientů dvěma dotazy – jinak by se na každé jméno ptalo zvlášť. Co se
  // nenačte (chyba, víc než 1000 řádků), dohledá se pak jednotlivě.
  async preloadNames(cache) {
    const c = db();
    const [lec, stu] = await Promise.all([
      c.from("lectors").select("id, name"),
      c.from("students").select("id, name"),
    ]);
    const fill = (prefix, rows) => (rows || []).forEach((r) => {
      if (!cache.has(prefix + r.name)) cache.set(prefix + r.name, r.id);
    });
    fill("L:", lec.data);
    fill("S:", stu.data);
  },
  _lessonRow(payload) {
    return {
      kind: payload.kind || "lesson",
      starts_at: payload.starts_at.toISOString(),
      ends_at: payload.ends_at.toISOString(),
      subject: payload.subject,
      room_id: payload.room_id || null,
      lector_id: payload.lector_id,
      mode: payload.mode,
      status: payload.status,
      done: payload.done,
      is_lead: !!payload.is_lead,
      description: payload.description,
      lesson_type: payload.lesson_type || "regular",
    };
  },
  // Žáci lekce jako id. Většinou jeden, skupinová lekce jich má víc – každý
  // dostane svůj řádek v attendance a čerpá kredit za celou délku lekce.
  // `students` posílá formulář ([{ name, fields }]). Kopírování lekcí
  // (Ctrl+V, + Týden) nese jen text z rozvrhu – jména oddělená čárkou.
  async _studentIds(payload, cache) {
    const list = payload.students ||
      studentNamesFromText(payload.student_names).map((name) => ({ name, fields: null }));
    const ids = [];
    for (const st of list) {
      const sid = await this._resolveStudent(st.name, st.fields, cache);
      if (sid && !ids.includes(sid)) ids.push(sid);
    }
    return ids;
  },

  // Plné založení / úprava jedné lekce (administrátor, auditor).
  async saveLesson(payload, id, cache) {
    const c = db();
    const lector_id = await this._resolveLector(payload.lector_name, cache);
    const row = this._lessonRow(Object.assign({}, payload, { lector_id }));
    let lessonId = id;
    if (id) {
      const { error } = await c.from("lessons").update(row).eq("id", id);
      if (error) throw error;
      await c.from("attendance").delete().eq("lesson_id", id);
    } else {
      const { data, error } = await c.from("lessons").insert(row).select("id").single();
      if (error) throw error;
      lessonId = data.id;
    }
    const ids = await this._studentIds(payload, cache);
    if (ids.length) {
      const { error } = await c.from("attendance")
        .insert(ids.map((student_id) => ({ lesson_id: lessonId, student_id })));
      if (error) throw error;
    }
    return { id: lessonId };
  },
  // Založí víc záznamů naráz (série, vložení, kopie týdne): jeden požadavek
  // na lekce a jeden na účast, místo několika na každý termín. Id se přidělují
  // tady, aby šla účast zapsat hned a nezáviselo se na pořadí, ve kterém
  // databáze nové řádky vrátí.
  async insertLessons(payloads, cache) {
    if (!payloads.length) return;
    cache = cache || new Map();
    const rows = [], att = [];
    for (const p of payloads) {
      const lector_id = await this._resolveLector(p.lector_name, cache);
      const row = Object.assign({ id: newId() }, this._lessonRow(Object.assign({}, p, { lector_id })));
      rows.push(row);
      (await this._studentIds(p, cache)).forEach((student_id) => att.push({ lesson_id: row.id, student_id }));
    }
    const c = db();
    const { error } = await c.from("lessons").insert(rows);
    if (error) throw error;
    if (att.length) {
      const { error: e2 } = await c.from("attendance").insert(att);
      if (e2) {
        // Lekce bez žáků by byly horší než žádné – ať dávka buď projde celá, nebo vůbec.
        try { await this.deleteLessons(rows.map((r) => r.id)); } catch (e) { console.error(e); }
        throw e2;
      }
    }
  },
  async deleteLesson(id) {
    const { error } = await db().from("lessons").delete().eq("id", id);
    if (error) throw error;
  },
  async deleteLessons(ids) {
    for (const part of chunks(ids, 80)) {
      const { error } = await db().from("lessons").delete().in("id", part);
      if (error) throw error;
    }
  },
};

const provider = SupabaseProvider;

// ---------- Přihlášení ----------
// Supabase Auth vrací hlášky anglicky. Appku používají lidi, co anglicky
// nemluví, tak ty, na které se dá narazit, přeložíme; ostatní projdou tak,
// jak přišly (radši cizí text než mlčení).
function authErrorCz(msg) {
  const m = String(msg || "");
  if (/Invalid login credentials/i.test(m)) return "Neplatný e-mail nebo heslo.";
  if (/Email not confirmed/i.test(m)) return "Účet ještě není potvrzený e-mailem.";
  if (/User already registered|already been registered/i.test(m)) return "Tenhle e-mail už účet má.";
  if (/Signups not allowed/i.test(m)) return "Zakládání účtů je v Supabase vypnuté (Authentication → Sign In / Providers → Email).";
  if (/invalid format|is invalid/i.test(m) && /email/i.test(m)) return "E-mail nemá správný tvar.";
  if (/Password should be at least/i.test(m)) return "Heslo je moc krátké.";
  if (/you can only request this after/i.test(m)) return "Moc pokusů za sebou – zkuste to za chvíli znovu.";
  if (/Failed to fetch|NetworkError/i.test(m)) return "Nedaří se spojit s databází. Zkontrolujte připojení k internetu.";
  return m;
}

// SUPABASE: skutečné přihlášení e-mailem/heslem, role z tabulky profiles.
const SupabaseAuth = {
  async signIn(email, password) {
    const c = db();
    const { data, error } = await c.auth.signInWithPassword({ email, password });
    if (error) throw new Error(authErrorCz(error.message));
    return await this._profile(c, data.user);
  },
  async current() {
    const c = db();
    const { data } = await c.auth.getSession();
    if (!data.session) return null;
    // Když administrátor přístup odebral, session v prohlížeči ještě chvíli
    // žije. _profile ji zneplatní a vyhodí chybu – tady z ní ale nesmí být
    // pád při startu, jen návrat na přihlášení.
    try { return await this._profile(c, data.session.user); }
    catch (e) { console.warn(e.message || e); return null; }
  },
  async _profile(c, user) {
    // Hvězdička schválně: výčet sloupců by na databázi bez spuštěné migrace
    // spadl na neznámém `active` a administrátor by se tiše propadl na lektora.
    const { data } = await c.from("profiles").select("*").eq("id", user.id).maybeSingle();
    // Administrátor umí účet zamknout (profiles.active = false) místo mazání,
    // ať se nepřijde o odpracované hodiny. Zamčený se nesmí dostat dovnitř –
    // heslo mu pořád funguje, takže ho musíme odmítnout tady.
    // Sloupec `active` přidává migrace_ucty_lektoru.sql; na databázi bez ní
    // přijde undefined a přihlášení funguje jako dřív.
    if (data && data.active === false) {
      try { await c.auth.signOut(); } catch (e) { console.error(e); }
      clearLocalAuth();
      throw new Error("Tento účet už nemá přístup. Ozvěte se administrátorovi.");
    }
    return { email: user.email, name: (data && data.name) || user.email, role: (data && data.role) || "lektor" };
  },
  // Zneplatnění session na serveru. Volá se „pošli a nečekej" – viz onLogout.
  async signOut() {
    const c = db();
    const { error } = await c.auth.signOut();
    if (error) throw error;
  },
};

const auth = SupabaseAuth;

// ---------- Stav ----------
const state = {
  date: new Date(),
  miniMonth: new Date(),
  view: "den",
  roomFilter: null, // null = vše
  // Vždy se zobrazuje jen jeden režim, ať se online a prezenční lekce
  // nemíchají v jednom sloupci ("all" z dřívějška spadne na 'offline').
  modeFilter: sessionStorage.getItem("poradys_mode") === "online" ? "online" : "offline",
  user: null, // { email, name, role }
  rooms: [],
  lessons: [],
  openLessonId: null,
  students: [], // klienti z kartotéky (telefon, ročník, kategorie)
  selection: new Set(), // id vybraných lekcí (admin)
  clipboard: [], // zkopírované lekce (admin)
  hourH: null, // výška hodiny; dopočítá se z okna a drží se do změny dne/okna
};

// Role: admin vidí všechno; auditor to samé kromě kartotéky (platby
// a kredit klientů); lektor jen čte rozvrh a hlásí odučenou lekci.
//
// Skoro celá appka se ptá isStaff() – „smí měnit rozvrh". Na isAdmin() se
// ptá jenom kartotéka a zacházení s administrátorskými účty, protože tam
// je ten jediný rozdíl mezi adminem a auditorem.
function isAdmin() { return state.user && state.user.role === "admin"; }
function isAuditor() { return state.user && state.user.role === "auditor"; }
function isStaff() { return isAdmin() || isAuditor(); }

// Ovládá se appka prstem, nebo myší? Rozhoduje o tom, jestli detail lekce
// otevírá jedno klepnutí, nebo dvojklik – viz buildEvent.
function isTouch() { return window.matchMedia("(pointer: coarse)").matches; }

const ROLE_LABELS = { admin: "administrátor", auditor: "auditor", lektor: "lektor" };
function roleLabel(r) { return ROLE_LABELS[r] || "lektor"; }

// Klienti z kartotéky – rozvrh z nich bere telefon a ročník k lekci
// a našeptává jména, ať nevznikají překlepy a duplicitní karty.
async function loadStudents() {
  try { state.students = await provider.getStudents(); }
  catch (e) { console.error(e); state.students = []; }
  const dl = $("studentsList");
  if (dl) {
    dl.innerHTML = state.students
      .filter((s) => s.status !== "former")
      .map((s) => '<option value="' + escapeHtml(s.name) + '">').join("");
  }
}

// ---------- Pomocné funkce ----------
// Klíč dne z lokálních složek data. Dřívější toISOString() převádělo na UTC,
// takže v letním čase (UTC+2) nesla buňka mini kalendáře datum o den posunuté
// a klik vybíral jiný den, než na který uživatel mířil.
function dayKey(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
function pad(n) { return String(n).padStart(2, "0"); }
function fmtTime(d) { return d.getHours() + ":" + pad(d.getMinutes()); }
function fmtRange(a, b) { return fmtTime(a) + " – " + fmtTime(b); }

const DOW = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"];
const DAYS_FULL = ["Neděle","Pondělí","Úterý","Středa","Čtvrtek","Pátek","Sobota"];

function fmtDateLong(d) {
  return DAYS_FULL[d.getDay()] + " " + d.getDate() + ". " + MONTHS[d.getMonth()] + " " + d.getFullYear();
}
function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function roomById(id) { return state.rooms.find((r) => r.id === id); }

// Překrývají se intervaly [aS,aE) a [bS,bE)?
function overlaps(aS, aE, bS, bE) { return aS < bE && bS < aE; }

// Řádek rozvrhu je buď lekce, nebo směna lektora u stolu (kdo tu dnes je).
function isShift(l) { return l.kind === "shift"; }
function isLesson(l) { return !isShift(l); }

// Je v daném dni už zapsaný stejný proužek „lektor u stolu"? Směny spolu
// nekolidují (lekce mají naopak vznikat uvnitř nich), takže tohle je jediná
// obrana proti tomu, aby se opakovaným zápisem dopředu nebo tlačítkem
// „+ Týden" nenadělaly zdvojené proužky přes celý rozvrh.
function sameShiftExists(list, roomId, starts, lectorName) {
  const kdo = String(lectorName || "").trim();
  return list.some((l) => isShift(l) &&
    l.room_id === roomId &&
    +l.starts_at === +starts &&
    String(l.lector_name || "").trim() === kdo);
}

// Najde v daném seznamu lekci, která koliduje (stejná místnost + překryv času).
// Online lekce (bez místnosti) se nekontrolují. Směny se nekontrolují vůbec –
// lekce se naopak mají zakládat uvnitř směny lektora.
function findConflict(dayLessons, roomId, start, end, excludeId) {
  if (!roomId) return null;
  return dayLessons.find(
    (l) => l.id !== excludeId && isLesson(l) && l.room_id === roomId && overlaps(start, end, l.starts_at, l.ends_at)
  );
}

function toast(msg) { showToast(msg, 3000); }

const STATUS_LABELS = {
  planned: "Naplánováno",
  done: "Odučeno (done)",
  cancelled: "Zrušeno",
  no_show: "Nedorazil",
};

// ---------- Načtení a vykreslení ----------
// Načtení dne. Když spojení selže (uspaný projekt, výpadek sítě), nesmí
// zůstat prázdná stránka bez vysvětlení – ukážeme chybu a tlačítko Zkusit znovu.
// `alongside` (nepovinné) je požadavek, který má doběhnout zároveň – nové
// načtení klientů po uložení lekce. Vykresluje se, až jsou hotové oba.
async function refresh(alongside) {
  try {
    [state.lessons] = await Promise.all([provider.getLessons(state.date), alongside]);
  } catch (e) {
    console.error(e);
    $("viewContainer").innerHTML =
      '<div class="placeholder">Data se nepodařilo načíst: ' + escapeHtml(e.message || e) +
      '<br><button id="retryBtn" class="primary-btn" style="margin-top:10px;padding:6px 14px;">Zkusit znovu</button></div>';
    const rb = $("retryBtn");
    if (rb) rb.onclick = () => refresh();
    return;
  }
  invalidateLayout(); // jiný den = může přibýt/zmizet řádek se směnami
  renderRoomFilter();
  renderMiniCalendar();
  renderToolbar();
  renderView();
}

// Filtr učeben. Dřív to byla mřížka 17 barevných dlaždic přes celou hlavičku;
// jako rozbalovací seznam dělá totéž a nebere výšku, kterou potřebuje rozvrh.
// Barvu učebny stejně nese záhlaví sloupce, takže legenda nechybí.
function renderRoomFilter() {
  const sel = $("roomSelect");
  const list = roomsForMode(state.modeFilter);
  // Po přepnutí Osobní/Online může vybraný stůl patřit do druhého režimu.
  if (state.roomFilter && !list.some((r) => r.id === state.roomFilter)) state.roomFilter = null;
  sel.innerHTML = '<option value="">Vše</option>' +
    list.map((r) =>
      '<option value="' + escapeHtml(r.id) + '"' + (state.roomFilter === r.id ? " selected" : "") +
      ' style="color:' + r.color + '">' + escapeHtml(r.name) + "</option>"
    ).join("");
  sel.onchange = () => {
    state.roomFilter = sel.value || null;
    renderView();
  };
}

function renderMiniCalendar() {
  const el = $("miniCalendar");
  const mm = state.miniMonth;
  const first = new Date(mm.getFullYear(), mm.getMonth(), 1);
  // pondělí = 0
  let offset = (first.getDay() + 6) % 7;
  const start = new Date(first);
  start.setDate(first.getDate() - offset);
  const today = new Date();

  let html = '<div class="mini-head">';
  html += '<button id="miniPrev">◀</button>';
  html += '<span class="m-title">' + MONTHS[mm.getMonth()] + " " + mm.getFullYear() + "</span>";
  html += '<button id="miniNext">▶</button></div>';
  html += '<div class="mini-grid">';
  DOW.forEach((d) => (html += '<div class="dow">' + d + "</div>"));

  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    let cls = "day";
    if (d.getMonth() !== mm.getMonth()) cls += " other";
    if (sameDay(d, today)) cls += " today";
    if (sameDay(d, state.date)) cls += " selected";
    html += '<div class="' + cls + '" data-date="' + dayKey(d) + '">' + d.getDate() + "</div>";
  }
  html += "</div>";
  el.innerHTML = html;

  el.querySelector("#miniPrev").onclick = () => {
    state.miniMonth = new Date(mm.getFullYear(), mm.getMonth() - 1, 1);
    renderMiniCalendar();
  };
  el.querySelector("#miniNext").onclick = () => {
    state.miniMonth = new Date(mm.getFullYear(), mm.getMonth() + 1, 1);
    renderMiniCalendar();
  };
  el.querySelectorAll(".day").forEach((cell) => {
    cell.onclick = () => {
      const [y, m, day] = cell.dataset.date.split("-").map(Number);
      state.date = new Date(y, m - 1, day);
      clearSelection();
      refresh();
    };
  });
}

function renderToolbar() {
  $("navDate").textContent = fmtDateLong(state.date);
  $("newLessonBtn").classList.toggle("hidden", !isStaff());
  $("newShiftBtn").classList.toggle("hidden", !isStaff());
  $("selectAllBtn").classList.toggle("hidden", !isStaff());
  // „Vše odučeno" má smysl jen na denním pohledu, kde je vidět, co se potvrzuje
  const doneAll = $("doneAllBtn");
  doneAll.classList.toggle("hidden", !isStaff() || state.view !== "den");
  const pending = isStaff() ? pendingLessonsOfDay().length : 0;
  doneAll.textContent = pending ? "✓ Odučeno (" + pending + ")" : "✓ Odučeno";
  doneAll.disabled = !pending;
  $("extendWeekBtn").classList.toggle("hidden", !isStaff());
  // Stažení rozvrhu do Excelu je pro administrátora a auditora, lektor ho
  // nepotřebuje – rozvrh si prohlíží přímo v appce.
  $("exportBtn").classList.toggle("hidden", !isStaff());
  // Kartotéka je jediné, co auditor nesmí – proto tady is_admin(), ne isStaff().
  $("kartotekaBtn").classList.toggle("hidden", !isAdmin());
  $("lektoriBtn").classList.toggle("hidden", !isStaff());
  $("usersBtn").classList.toggle("hidden", !isStaff());
  $("settingsBtn").classList.toggle("hidden", !isStaff());
  document.querySelectorAll(".view-tabs button[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === state.view);
  });
}

// Výška hodiny se počítá ještě před vykreslením, takže se napoprvé netrefí
// (lišta se na úzkém okně teprve zalomí). Doměříme ji tedy jednou po vložení
// do DOM a VÝSLEDEK SI ULOŽÍME – jinak by se celá mřížka překreslovala dvakrát
// při každém kliknutí na lekci, což je přesně to, co appku sekalo.
// Znovu se počítá jen při změně dne (může přibýt/zmizet řádek se směnami)
// a při změně velikosti okna.
let _needsFit = false;

function ensureHourHeight(withShiftRow) {
  if (state.hourH == null) {
    state.hourH = computeHourHeight(withShiftRow);
    _needsFit = true;
  }
  return state.hourH;
}
function invalidateLayout() { state.hourH = null; }

function renderView() {
  const c = $("viewContainer");
  if (state.view === "den") {
    c.innerHTML = "";
    c.appendChild(buildDayView());
    if (_needsFit) {
      _needsFit = false;
      requestAnimationFrame(() => {
        const grid = c.querySelector(".day-grid");
        if (!grid) return;
        const hours = CFG.DAY_END_HOUR - CFG.DAY_START_HOUR;
        const spare = window.innerHeight - grid.getBoundingClientRect().bottom - 8;
        if (Math.abs(spare) < 10) return;
        // korekce se dopočítá rovnou, žádné opakované přibližování.
        // Dolů se smí jen po requiredHourHeight – pod ním by se z buňky
        // ztratily povinné řádky, a to je horší než svislé rolování.
        const fixed = Math.max(requiredHourHeight(), Math.min(80, Math.round(state.hourH + spare / hours)));
        if (fixed === state.hourH) return;
        state.hourH = fixed;
        renderView();
      });
    }
  } else if (state.view === "agenda") { c.innerHTML = ""; c.appendChild(buildAgenda()); }
  else c.innerHTML = '<div class="placeholder">Pohled „' + state.view + '" je zatím jen náhled. Hlavní je denní rozvrh.</div>';
}

// Osobní a online výuka mají každá své stoly: fyzické („Matematická stůl 1")
// a online („Online 1, Online 2…", rooms.mode = 'online' – viz
// migrace_online_stoly.sql). Dřív online rozvrh kreslil fyzické stoly
// a lektoři nevěděli, jestli jsou zapsaní online, nebo na pobočce.
function roomMode(r) { return r && r.mode === "online" ? "online" : "offline"; }
function hasOnlineRooms() { return state.rooms.some((r) => roomMode(r) === "online"); }
// Stoly daného režimu. Databáze bez online stolů (nespuštěná migrace) kreslí
// online výuku do fyzických stolů jako dřív.
function roomsForMode(mode) {
  return hasOnlineRooms() ? state.rooms.filter((r) => roomMode(r) === mode) : state.rooms;
}

function visibleRooms() {
  const list = roomsForMode(state.modeFilter);
  return state.roomFilter ? list.filter((r) => r.id === state.roomFilter) : list;
}

// Přepne rozvrh na osobní, nebo online výuku (přepínač v liště i po uložení
// lekce z druhého režimu, ať zmizelá lekce nevypadá jako ztracená).
function setModeFilter(mode) {
  state.modeFilter = mode === "online" ? "online" : "offline";
  sessionStorage.setItem("poradys_mode", state.modeFilter);
  const sel = $("modeSelect");
  if (sel) sel.value = state.modeFilter;
}

// Filtr podle dropdownu Prezenční/Online v toolbaru.
function matchesMode(l) {
  return (l.mode || "offline") === state.modeFilter;
}

// Výška jedné hodiny se dopočítá tak, aby se celý den (8–21) vešel do volné
// plochy pod lištami – rozvrh se pak celý vejde na jednu obrazovku bez
// svislého rolování. Na malých displejích má spodní mez (radši malý scroll
// než nečitelně nízké bloky); CFG.HOUR_HEIGHT je záloha, když nejde změřit.
// Rozměry buňky lekce – MUSÍ sedět s .event ve styles.css.
// 10 + 12 + 12 + 10 + 10 = 54 px na pět povinných řádků (čas, příjmení,
// jméno, lektor, předmět) + 2 px padding + 2 px rámeček.
const EV_LINE_H = 10;   // výška jednoho řádku s poznámkou
const EV_MIN_H = 58;    // blok, do kterého se vejde všech pět řádků

// Dno pro výšku hodiny: do HODINOVÉ lekce se musí vejít všech pět
// povinných řádků. Když se den přestane vejít na obrazovku, radši ať se roluje
// svisle, než aby se z buňky ztratilo jméno žáka nebo lektor.
//
// Dřív se dno počítalo podle NEJKRATŠÍ lekce dne, takže jediná půlhodinová
// lekce zdvojnásobila výšku celého dne a rozvrh se musel rolovat. Teď
// kratší lekce mřížku nenatahují – vykreslí se zhuštěně (viz buildEvent).
function requiredHourHeight() {
  return EV_MIN_H + 2; // +2 = mezera mezi bloky (buildEvent odečítá 2 px z výšky slotu)
}

function computeHourHeight(withShiftRow) {
  const hours = CFG.DAY_END_HOUR - CFG.DAY_START_HOUR;
  const minHH = requiredHourHeight();
  const vc = $("viewContainer");
  if (!vc) return Math.max(CFG.HOUR_HEIGHT, minHH);
  // Volná výška pod lištami = od horní hrany plochy po spodek okna.
  // Bereme pozici v okně (getBoundingClientRect), ne clientHeight – ta bývá
  // při stavbě ještě nedopočítaná (lišta a nápověda se teprve srovnávají).
  const top = vc.getBoundingClientRect().top;
  const avail = window.innerHeight - top - 8;
  // záhlaví sloupců + okraje mřížky (+ řádek se směnami, když se zobrazuje)
  const OVERHEAD = 40 + (withShiftRow ? shiftRowHeight() + 1 : 0);
  const fit = Math.floor((avail - OVERHEAD) / hours);
  // Dno drží čitelnost buňky, strop (80) brání zbytečně rozvláčné mřížce.
  return Math.max(minHH, Math.min(fit, 80));
}

// Ve sloupci je málo místa, tak celé hodiny píšeme bez ":00" (8–12, 12:30–17).
function fmtHourShort(d) {
  return d.getMinutes() ? d.getHours() + ":" + pad(d.getMinutes()) : String(d.getHours());
}

// Směny zobrazeného dne pro daný stůl.
function shiftsOf(roomId) {
  return state.lessons
    .filter((l) => isShift(l) && l.room_id === roomId && matchesMode(l))
    .sort((a, b) => a.starts_at - b.starts_at);
}
function dayHasShifts() {
  return state.lessons.some((l) => isShift(l) && matchesMode(l));
}

// Nejvíc směn u jednoho stolu – podle toho je řádek vysoký ve všech sloupcích.
// Stejná výška je nutná, jinak by se sloupce svisle rozjely proti časové ose.
function maxShiftsPerRoom() {
  return visibleRooms().reduce((m, r) => Math.max(m, shiftsOf(r.id).length), 0);
}
// Proužek lektora má dva řádky – jméno a pod ním čas. Na jednom řádku se
// „Kunkelová 8–13" do úzkého sloupce nevešlo a ořezávalo se právě jméno.
// Musí sedět s .shift-chip ve styles.css: 12 px jméno + 10 px čas + rámeček.
const SHIFT_CHIP_H = 25; // výška proužku (24 px) + 1 px mezera
function shiftRowHeight() {
  const n = Math.min(maxShiftsPerRoom(), 4); // víc než 4 lektory u stolu = rolování
  return n ? n * SHIFT_CHIP_H + 5 : 0;
}

// Řádek pod názvem stolu: kdo je tu dnes a od kolika do kolika.
// Když v daném dni není ani jedna směna, řádek se nikde nevykreslí; jinak ho
// dostanou VŠECHNY sloupce (i prázdné), aby zůstaly stejně vysoké.
function buildShiftRow(room) {
  const row = document.createElement("div");
  row.className = "shift-row";
  row.style.height = shiftRowHeight() + "px";
  if (!room) return row; // sloupec s časy – jen drží výšku

  shiftsOf(room.id).forEach((s) => {
    const name = s.lector_name || "?";
    const time = fmtHourShort(s.starts_at) + "–" + fmtHourShort(s.ends_at);
    const chip = document.createElement("span");
    chip.className = "shift-chip" + (s.is_lead ? " lead" : "");
    // Hvězdička drží význam i tam, kde barva zmizí (tisk, export do PDF).
    chip.innerHTML =
      '<span class="sc-name">' + (s.is_lead ? "★ " : "") + escapeHtml(name) + "</span>" +
      '<span class="sc-time">' + escapeHtml(time) + "</span>";
    // v úzkém sloupci se text ořízne, celý je proto vždy v tooltipu
    chip.title = (s.is_lead ? "Hlavní lektor dne – " : "") +
      name + " " + time + (s.description ? " – " + s.description : "");
    if (isStaff()) {
      chip.classList.add("editable");
      chip.onclick = (e) => { e.stopPropagation(); openDetail(s.id); };
    }
    row.appendChild(chip);
  });
  return row;
}

// Barva písma v záhlaví stolu. Bílé písmo bylo čitelné jen na tmavých
// barvách (Office); na světle zelené, růžové a modré skoro mizelo. Vybere se
// bílá, nebo skoro černá – podle toho, která má s barvou stolu větší
// kontrast (výpočet podle WCAG). Při změně barvy v číselníku se to
// přizpůsobí samo.
function headTextColor(bg) {
  let hex = String(bg || "").trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = hex.split("").map((c) => c + c).join("");
  if (!/^[0-9a-f]{6}$/i.test(hex)) return "#fff";
  const n = parseInt(hex, 16);
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  const vsWhite = 1.05 / (L + 0.05);
  const vsDark = (L + 0.05) / 0.0556; // #111
  return vsWhite >= vsDark ? "#fff" : "#111";
}

function buildDayView() {
  const wrap = document.createElement("div");
  wrap.className = "day-scroll";
  const grid = document.createElement("div");
  grid.className = "day-grid";

  const showShiftRow = dayHasShifts();
  const HH = ensureHourHeight(showShiftRow);
  const hours = CFG.DAY_END_HOUR - CFG.DAY_START_HOUR;
  const bodyH = hours * HH;
  const lineCss =
    "repeating-linear-gradient(to bottom, transparent 0, transparent " +
    (HH - 1) + "px, var(--line) " + (HH - 1) +
    "px, var(--line) " + HH + "px)";

  // Sloupec s časy
  const timeCol = document.createElement("div");
  timeCol.className = "col time";
  timeCol.innerHTML = '<div class="col-head"></div>';
  if (showShiftRow) timeCol.appendChild(buildShiftRow(null));
  const timeBody = document.createElement("div");
  timeBody.className = "col-body";
  timeBody.style.height = bodyH + "px";
  for (let h = CFG.DAY_START_HOUR; h <= CFG.DAY_END_HOUR; h++) {
    const lbl = document.createElement("div");
    lbl.className = "time-label";
    lbl.style.top = (h - CFG.DAY_START_HOUR) * HH + "px";
    lbl.textContent = h + ":00";
    timeBody.appendChild(lbl);
  }
  timeCol.appendChild(timeBody);
  grid.appendChild(timeCol);

  // Sloupce učeben
  visibleRooms().forEach((room) => {
    const col = document.createElement("div");
    col.className = "col";
    const head = document.createElement("div");
    head.className = "col-head";
    head.style.background = room.color;
    head.style.color = headTextColor(room.color);
    head.textContent = room.name;
    col.appendChild(head);

    // Kdo je dnes u tohohle stolu a od kolika do kolika (směny).
    if (showShiftRow) col.appendChild(buildShiftRow(room));

    const body = document.createElement("div");
    body.className = "col-body" + (isStaff() ? " admin" : "");
    body.style.height = bodyH + "px";
    body.style.background = lineCss;

    // Dvojklik do prázdna zakládá lekci – obsluhuje ho setupBoxSelect,
    // odsud si bere jen to, ke kterému stolu sloupec patří.
    body.dataset.room = room.id;

    state.lessons
      .filter((l) => isLesson(l) && l.room_id === room.id && matchesMode(l))
      .forEach((l) => body.appendChild(buildEvent(l, room)));

    col.appendChild(body);
    grid.appendChild(col);
  });

  wrap.appendChild(grid);
  if (isStaff()) setupBoxSelect(wrap);
  return wrap;
}

// Výběr lekcí tažením myši přes prázdnou plochu rozvrhu (jen admin).
function setupBoxSelect(wrap) {
  wrap.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest(".event")) return;     // klik na lekci řeší buildEvent
    if (e.target.closest(".shift-row")) return; // klik na směnu otevírá její detail
    const startX = e.clientX, startY = e.clientY;
    let rect = null;
    const additive = e.ctrlKey || e.metaKey;

    const onMove = (me) => {
      const dx = Math.abs(me.clientX - startX), dy = Math.abs(me.clientY - startY);
      if (!rect && dx + dy > 4) {
        rect = document.createElement("div");
        rect.className = "select-rect";
        document.body.appendChild(rect);
      }
      if (rect) {
        const x = Math.min(startX, me.clientX), y = Math.min(startY, me.clientY);
        rect.style.left = x + "px";
        rect.style.top = y + "px";
        rect.style.width = Math.abs(me.clientX - startX) + "px";
        rect.style.height = Math.abs(me.clientY - startY) + "px";
      }
    };

    const onUp = (ue) => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      if (!rect) {
        // Dvojklik do prázdna = nová lekce na daném čase a stole.
        // Nejde použít událost "dblclick": první klik zruší výběr a překreslí
        // mřížku, takže druhý klik dopadne na úplně nový element a prohlížeč
        // dvojklik nerozpozná. Proto si dvojklik hlídáme sami z času a pozice.
        const now = Date.now();
        const isDouble = _lastEmptyClick &&
          now - _lastEmptyClick.t < 400 &&
          Math.abs(ue.clientX - _lastEmptyClick.x) < 6 &&
          Math.abs(ue.clientY - _lastEmptyClick.y) < 6;
        _lastEmptyClick = { t: now, x: ue.clientX, y: ue.clientY };
        if (isDouble && isStaff()) {
          _lastEmptyClick = null;
          createAtPoint(ue);
          return;
        }
        // jen kliknutí do prázdna = zrušit výběr (překreslujeme jen když je co)
        if (!additive && state.selection.size) { state.selection.clear(); renderView(); }
        return;
      }
      const box = { l: Math.min(startX, ue.clientX), r: Math.max(startX, ue.clientX), t: Math.min(startY, ue.clientY), b: Math.max(startY, ue.clientY) };
      rect.remove();
      if (!additive) state.selection.clear();
      wrap.querySelectorAll(".event").forEach((el) => {
        const r = el.getBoundingClientRect();
        if (r.left < box.r && r.right > box.l && r.top < box.b && r.bottom > box.t) {
          state.selection.add(el.dataset.id);
        }
      });
      renderView();
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

let _lastEmptyClick = null;

// Z místa kliknutí odvodí stůl a hodinu a otevře formulář nové lekce.
function createAtPoint(ev) {
  const body = ev.target.closest && ev.target.closest(".col-body");
  if (!body || !body.dataset.room) return;
  const y = ev.clientY - body.getBoundingClientRect().top;
  const hours = y / (state.hourH || CFG.HOUR_HEIGHT);
  const h = Math.min(
    Math.max(CFG.DAY_START_HOUR + Math.floor(hours), CFG.DAY_START_HOUR),
    CFG.DAY_END_HOUR - 1
  );
  const starts = new Date(state.date);
  starts.setHours(h, 0, 0, 0);
  openCreate("lesson", { starts_at: starts, room_id: body.dataset.room });
}

function clearSelection() {
  if (state.selection.size) { state.selection.clear(); }
}

// Vybere všechny lekce zobrazeného dne (jen admin).
// Bere jen lekce aktuálního režimu (Prezenční/Online), ať se nekopíruje nic skrytého.
function selectAllDay() {
  if (!isStaff()) return;
  state.selection = new Set(state.lessons.filter((l) => isLesson(l) && matchesMode(l)).map((l) => l.id));
  renderView();
  toast("Vybráno " + state.selection.size + " lekcí.");
}

// Rozdělí jméno klienta na příjmení (první slovo) a křestní jméno (zbytek).
// V kartotéce je zapsané česky, tedy „Hamouz Ondřej" – příjmení vpředu.
// Skupina (víc jmen oddělených čárkou) se nedělí, jinak by se jména pomíchala.
function splitStudentName(s) {
  const t = String(s || "").trim();
  if (!t || t.includes(",")) return { last: t, first: "" };
  const i = t.indexOf(" ");
  if (i < 0) return { last: t, first: "" };
  return { last: t.slice(0, i), first: t.slice(i + 1).trim() };
}

// Žáci lekce jako seznam jmen. Pohled lesson_details je slepí do jednoho
// textu (seřazené podle jména, oddělené čárkou).
function studentNamesFromText(t) {
  return String(t || "").split(",").map((x) => x.trim()).filter(Boolean);
}
// „1 žák / 2 žáci / 5 žáků"
function pupilWord(n) { return n === 1 ? "žák" : n >= 2 && n <= 4 ? "žáci" : "žáků"; }

// Jeden řádek o žákovi z kartotéky: „Novák Jan · 5. třída ZŠ · tel. 777…"
function studentLine(name, withPhone) {
  const s = findStudent(name);
  const bits = s ? [[s.grade, s.category].filter(Boolean).join(" "), withPhone && s.phone ? "tel. " + s.phone : ""] : [];
  return [name].concat(bits.filter(Boolean)).join(" · ");
}

function buildEvent(l, room) {
  const startMin = l.starts_at.getHours() * 60 + l.starts_at.getMinutes();
  const endMin = l.ends_at.getHours() * 60 + l.ends_at.getMinutes();
  const HH = state.hourH || CFG.HOUR_HEIGHT;
  const top = ((startMin - CFG.DAY_START_HOUR * 60) / 60) * HH;
  const height = Math.max(16, ((endMin - startMin) / 60) * HH - 2);

  const sub = [l.subject && l.subject !== "—" ? l.subject : null, l.lector_name].filter(Boolean).join(" · ");
  const note = (l.description || "").trim();
  const level = [l.student_grade, l.student_category].filter(Boolean).join(" ").trim();
  const phone = (l.student_phone || "").trim();
  // Skupinová lekce: nahoře příjmení všech žáků, pod tím kolik jich je.
  // Celá jména jsou v tooltipu a v detailu lekce.
  const names = studentNamesFromText(l.student_names);
  const group = names.length > 1;
  const who = group
    ? { last: names.map((x) => splitStudentName(x).last).join(", "), first: names.length + " " + pupilWord(names.length) }
    : splitStudentName(l.student_names);
  const subject = (l.subject && l.subject !== "—" ? l.subject : "") +
    (l.mode === "online" ? (l.subject && l.subject !== "—" ? " · " : "") + "ONLINE" : "");

  const ev = document.createElement("div");
  // Lekce kratší než hodina se do mřížky stavěné na hodinové lekce
  // nevejde celá – blok se zhustí (viz níž), mřížka se kvůli ní nenatahuje.
  const compact = height < EV_MIN_H;
  // Vnitřní výška bloku: bez rámečku (2 px) a paddingu (2 px).
  const inner = height - 4;
  const tiny = compact && inner < 11; // čtvrthodinovka – jen jméno, drobně
  const extra = isLesson(l) && l.lesson_type === "extra";
  ev.className =
    "event" +
    (compact ? " compact" : "") +
    (tiny ? " tiny" : "") +
    (extra ? " is-extra" : "") +
    (l.done ? " is-done" : "") +
    (l.status === "cancelled" ? " is-cancelled" : "") +
    (state.selection.has(l.id) ? " selected" : "");
  ev.dataset.id = l.id;
  ev.style.top = top + "px";
  ev.style.height = height + "px";
  // Mimořádná lekce je celá žlutá – barvu místnosti u ní nepotřebujeme,
  // tu nese už sloupec, ve kterém blok stojí. Barvu dává třída .is-extra,
  // proto se tady inline pozadí nenastavuje (jinak by CSS přebilo).
  // Barvu stolu si jde změnit v Nastavení, takže i písmo v bloku se musí řídit
  // podle ní – bílé na světlé barvě by nešlo přečíst.
  if (!extra) {
    ev.style.background = room.color;
    const fg = headTextColor(room.color);
    ev.style.color = fg;
    if (fg !== "#fff") ev.style.textShadow = "none";
  }

  // Pevné pořadí řádků: čas od–do / příjmení / jméno / lektor / předmět /
  // poznámka. U hodinové a delší lekce je prvních pět VŽDY vidět – výška
  // hodiny se dopočítává tak, aby se do hodinové lekce vešly (requiredHourHeight).
  // Poznámka je jediná, co se zahodí, když na ni nezbude místo; celá je pak
  // v tooltipu a v detailu. Prázdné řádky se nevykreslují, ať nezůstává díra
  // (žák bez křestního jména, lekce bez lektora). Ročník a telefon jsou
  // v detailu lekce.
  //
  // Kratší lekce se zhustí podle toho, kolik místa má (prahy v px sedí
  // s výškami řádků .event.compact ve styles.css):
  //   50+ – čas / příjmení / jméno / lektor / předmět
  //   39+ – čas / příjmení a jméno na jednom řádku / lektor / předmět
  //   30+ – čas / příjmení a jméno / lektor · předmět
  //   21+ – příjmení a jméno / lektor · předmět
  //   méně – jen jméno, drobným písmem
  // Všechno ostatní je v tooltipu a v detailu lekce.
  const noteFits = height >= EV_MIN_H + EV_LINE_H;
  const row = (cls, txt) => (txt ? '<div class="' + cls + '">' + escapeHtml(txt) + "</div>" : "");
  const lecSubj = [l.lector_name || "", subject].filter(Boolean).join(" · ");
  const fullName = group ? who.last : [who.last, who.first].filter(Boolean).join(" ");
  const time = row("e-time", fmtTime(l.starts_at) + "–" + fmtTime(l.ends_at));
  if (!compact) {
    ev.innerHTML =
      time +
      row("e-last", who.last) +
      row("e-first", who.first) +
      row("e-lector", l.lector_name || "") +
      row("e-subject", subject) +
      (note && noteFits ? row("e-note", note) : "");
  } else if (inner >= 50) {
    ev.innerHTML = time + row("e-last", who.last) + row("e-first", who.first) +
      row("e-lector", l.lector_name || "") + row("e-subject", subject);
  } else if (inner >= 39) {
    ev.innerHTML = time + row("e-last", fullName) + row("e-lector", l.lector_name || "") + row("e-subject", subject);
  } else if (inner >= 30) {
    ev.innerHTML = time + row("e-last", fullName) + row("e-lector", lecSubj);
  } else if (inner >= 21) {
    ev.innerHTML = row("e-last", fullName) + row("e-lector", lecSubj);
  } else {
    ev.innerHTML = row("e-last", fullName);
  }

  ev.title = [
    fmtRange(l.starts_at, l.ends_at) + " · " + (room ? room.name : ""),
    extra ? "MIMOŘÁDNÁ lekce (jednorázová)" : "",
    group
      ? "Skupina – " + names.length + " " + pupilWord(names.length) + ":\n" + names.map((x) => "  " + studentLine(x, true)).join("\n")
      : (l.student_names || "—") + (level ? " · " + level : ""),
    phone && !group ? "Tel: " + phone : "",
    sub,
    note ? "Poznámka: " + note : "",
  ].filter(Boolean).join("\n");

  if (isStaff() && isTouch()) {
    // Prstem otevírá detail JEDNO klepnutí. Dvojklepnutí bere prohlížeč jako
    // přiblížení stránky, takže se místo detailu jen škubne obrazem – a výběr
    // lekcí, kvůli kterému je na myši jednoduchý klik obsazený, se stejně dělá
    // tažením myši, Ctrl+klikem a klávesou Delete. Nic z toho na telefonu není.
    ev.onclick = (e) => { e.stopPropagation(); openDetail(l.id); };
  } else if (isStaff()) {
    // Myš: klik = výběr (Ctrl/⌘ přidává), dvojklik = úprava.
    ev.onclick = (e) => {
      e.stopPropagation();
      if (e.ctrlKey || e.metaKey) {
        if (state.selection.has(l.id)) state.selection.delete(l.id);
        else state.selection.add(l.id);
      } else {
        state.selection.clear();
        state.selection.add(l.id);
      }
      renderView();
    };
    ev.ondblclick = (e) => { e.stopPropagation(); openDetail(l.id); };
  } else {
    // Lektor: klik otevře detail (zápis popisu / potvrzení).
    ev.onclick = () => openDetail(l.id);
  }
  return ev;
}

function buildAgenda() {
  const wrap = document.createElement("div");
  wrap.className = "agenda";
  const lessons = state.lessons
    .filter((l) => isLesson(l) && (!state.roomFilter || l.room_id === state.roomFilter) && matchesMode(l))
    .slice()
    .sort((a, b) => a.starts_at - b.starts_at);

  if (!lessons.length) {
    wrap.innerHTML = '<div class="placeholder">Žádné lekce pro tento den.</div>';
    return wrap;
  }
  lessons.forEach((l) => {
    const room = roomById(l.room_id);
    const row = document.createElement("div");
    row.className = "agenda-row";
    row.innerHTML =
      '<span class="dot" style="background:' + (room ? room.color : "#999") + '"></span>' +
      '<span class="a-time">' + fmtRange(l.starts_at, l.ends_at) + "</span>" +
      '<span class="a-main"><b>' + escapeHtml(l.student_names || "") + "</b> – " +
      escapeHtml([l.subject, l.lector_name].filter((x) => x && x !== "—").join(", ")) +
      " <span style='color:#999'>(" + (room ? room.name : "") + ")</span></span>" +
      '<span class="a-status">' + (STATUS_LABELS[l.status] || l.status) + (l.done ? " ✓" : "") + "</span>";
    row.onclick = () => openDetail(l.id);
    wrap.appendChild(row);
  });
  return wrap;
}

// ---------- Detail panel ----------
function metaRow(k, v) {
  return '<div class="meta-row"><span class="k">' + k + '</span><span class="v">' + v + "</span></div>";
}
function statusOptions(sel) {
  return Object.keys(STATUS_LABELS)
    .map((k) => '<option value="' + k + '"' + (k === sel ? " selected" : "") + ">" + STATUS_LABELS[k] + "</option>")
    .join("");
}
// Nabídka stolů ve formuláři – jen stoly zvoleného režimu.
function roomOptions(sel, mode) {
  return '<option value="">' + (hasOnlineRooms() ? "— bez stolu —" : "— bez místnosti (online) —") + "</option>" +
    roomsForMode(mode).map((r) => '<option value="' + r.id + '"' + (r.id === sel ? " selected" : "") + ">" + escapeHtml(r.name) + "</option>").join("");
}

// Přepnutí Režimu ve formuláři vymění nabídku stolů. Vybraný stůl se přenese
// na stůl se stejným pořadím v druhém režimu (Matematická stůl 1 -> Online 12
// a zpátky), ať se lekce neocitne bez stolu.
function swapRoomForMode(mode) {
  const sel = $("fRoom");
  if (!sel || !hasOnlineRooms()) return;
  const cur = roomById(sel.value);
  let target = "";
  if (cur && roomMode(cur) === mode) target = cur.id;
  else if (cur) {
    const other = roomsForMode(mode)[roomsForMode(roomMode(cur)).indexOf(cur)];
    target = other ? other.id : "";
  }
  sel.innerHTML = roomOptions(target, mode);
}
function timeVal(d) { return pad(d.getHours()) + ":" + pad(d.getMinutes()); }

// Otevření existující lekce
function openDetail(id) {
  const l = state.lessons.find((x) => x.id === id);
  if (!l) return;
  state.openLessonId = id;
  if (isStaff()) renderAdminForm(l, isShift(l) ? "Lektor u stolu" : "Detail lekce");
  else renderLektorForm(l);
  showPanel();
}

// Admin: nová lekce (kind = 'lesson') nebo nová směna lektora (kind = 'shift').
// `slot` (nepovinné) předvyplní čas a stůl – používá ho dvojklik do prázdna
// v rozvrhu, díky kterému jde zapsat i lekce, která už proběhla.
function openCreate(kind, slot) {
  state.openLessonId = null;
  const base = slot ? new Date(slot.starts_at) : defaultStart();
  const end = new Date(base);
  end.setHours(end.getHours() + (kind === "shift" ? 4 : 1));
  renderAdminForm(
    { starts_at: base, ends_at: end, room_id: (slot && slot.room_id) || "",
      lector_name: "", subject: "", student_names: "",
      // Režim podle toho, který rozvrh je otevřený – v online rozvrhu se
      // zakládá online lekce i online zápis lektora, ne osobní.
      mode: state.modeFilter, status: "planned", done: false, description: "", kind: kind || "lesson" },
    kind === "shift" ? "Nový lektor u stolu" : "Nová lekce"
  );
  showPanel();
}

// Nová lekce začíná nejbližší celou hodinou (u dnešního dne tou právě
// probíhající), ne natvrdo v 8:00 – to se muselo pokaždé přepisovat.
function defaultStart() {
  const d = new Date(state.date);
  const now = new Date();
  const h = sameDay(d, now)
    ? Math.min(Math.max(now.getHours(), CFG.DAY_START_HOUR), CFG.DAY_END_HOUR - 1)
    : CFG.DAY_START_HOUR;
  d.setHours(h, 0, 0, 0);
  return d;
}

// Formulář pro administrátora (plná editace).
// Jestli jde o lekci, nebo o zápis „kdo je u stolu od kolika do kolika",
// určuje tlačítko, kterým se formulář otevřel („+ Lekce" / „+ Lektor") –
// ručně se to už nepřepíná, jen se to nese v skrytém poli. U směny nemá smysl
// žák, předmět ani odučeno, tak se ta pole schovají.
function renderAdminForm(l, title) {
  const shift = l.kind === "shift";
  const isNew = !state.openLessonId;
  const lessonType = l.lesson_type === "extra" ? "extra" : "regular";
  $("detailTitle").textContent = title;
  // Panel je rozdělený na dvě části: nahoře to, co člověk hledá pokaždé
  // (kdo, kdy, kde, co), pod čarou sbalené věci, které se mění výjimečně
  // (stav, odučeno, režim, opakování). Dřív bylo všechno v jedné hromadě
  // a hledalo se v tom špatně.
  $("detailBody").innerHTML =
    '<div class="detail-main">' +
      // Žáci: většinou jeden, u skupinové lekce víc. Každý má svůj řádek.
      '<div id="lessonOnly"' + (shift ? ' class="hidden"' : "") + ">" +
        '<div class="field"><label id="fStudentsLabel">Žák</label>' +
          '<div id="fStudents" class="student-rows">' + studentRowsHtml(studentNamesFromText(l.student_names)) + "</div>" +
          '<button type="button" id="fAddStudent" class="add-student">+ Přidat dalšího žáka</button>' +
        "</div>" +
      "</div>" +
      '<div class="field-row">' +
        fieldHtml("Datum", '<input type="date" id="fDate" value="' + dayKey(l.starts_at) + '">') +
        fieldHtml("Začátek", '<input type="time" id="fStart" value="' + timeVal(l.starts_at) + '">') +
        fieldHtml("Konec", '<input type="time" id="fEnd" value="' + timeVal(l.ends_at) + '">') +
      "</div>" +
      // Druh lekce: klasická se opakuje každý týden ve stejný čas, mimořádná
      // je jednorázová. Jen u lekcí – směna lektora žádný druh nemá.
      '<div id="typeBox"' + (shift ? ' class="hidden"' : "") + ">" +
        fieldHtml("Druh lekce",
          '<select id="fLessonType">' +
            '<option value="regular"' + (lessonType === "regular" ? " selected" : "") + ">Klasická – opakovaná (chodí pravidelně)</option>" +
            '<option value="extra"' + (lessonType === "extra" ? " selected" : "") + ">Mimořádná – jednorázová</option>" +
          "</select>") +
      "</div>" +
      // Blok „naplánovat i další termíny" je společný pro lekci i pro směnu.
      // Lektor u stolu sedí obvykle každý týden stejně, takže se stejně jako
      // lekce zapíše na několik týdnů dopředu a nemusí se to klikat pořád
      // dokola. U lekce se blok schová, když je mimořádná; u směny je vždycky.
      '<div id="repeatBox" class="repeat-box' + (shift || lessonType === "regular" ? "" : " hidden") + '">' +
        repeatBoxHtml(isNew, shift) +
      "</div>" +
      fieldHtml(shift ? "Stůl / učebna" : "Místnost / stůl", '<select id="fRoom">' + roomOptions(l.room_id, l.mode) + "</select>") +
      '<div class="field-row">' +
        '<div id="lessonOnly2"' + (shift ? ' class="hidden"' : "") + ' style="flex:1;">' +
          fieldHtml("Předmět", '<input type="text" id="fSubject" value="' + escapeHtml(l.subject || "") + '">') +
        "</div>" +
        fieldHtml("Lektor", '<input type="text" id="fLector" list="lectorsList" value="' + escapeHtml(l.lector_name || "") + '">') +
      "</div>" +
      // Hvězdička = hlavní lektor dne. Je to provozní role (kdo dnes „drží"
      // pobočku), proto patří nahoru k lektorovi, ne do sbalených nastavení.
      // Označit jde víc lidí najednou – na pobočce běžně drží službu dva
      // (dopoledne a odpoledne, nebo každý jiné patro).
      '<div id="shiftOnly"' + (shift ? "" : ' class="hidden"') + ">" +
        '<label class="check"><input type="checkbox" id="fLead"' + (l.is_lead ? " checked" : "") +
        "> ★ Hlavní lektor dne</label>" +
        '<div class="role-note">Proužek se v rozvrhu zvýrazní žlutě a dostane hvězdičku. ' +
        "Hlavních lektorů může být v jednom dni víc – hvězdička se ostatním nesundává.</div>" +
      "</div>" +
      fieldHtml("Poznámka", '<textarea id="fDesc">' + escapeHtml(l.description || "") + "</textarea>") +
    "</div>" +

    '<details class="detail-more"' + (shift ? " open" : "") + ">" +
      "<summary>Další nastavení</summary>" +
      '<div id="lessonOnly3"' + (shift ? ' class="hidden"' : "") + ">" +
        '<div class="field-row">' +
          fieldHtml("Stav", '<select id="fStatus">' + statusOptions(l.status) + "</select>") +
          fieldHtml("Režim", '<select id="fMode"><option value="offline"' + (l.mode !== "online" ? " selected" : "") + ">Osobní</option><option value=\"online\"" + (l.mode === "online" ? " selected" : "") + ">Online</option></select>") +
        "</div>" +
        '<label class="check"><input type="checkbox" id="fDone"' + (l.done ? " checked" : "") + "> Odučeno</label>" +
      "</div>" +
      (shift ? '<div class="role-note">Směna se ukáže jako řádek pod názvem stolu. Nepočítá se do odpracovaných hodin ani nečerpá kredit žáka.</div>' : "") +
    "</details>" +
    // Lekce vs. směna se nepřepíná ručně – nese to tlačítko, kterým se
    // formulář otevřel.
    '<input type="hidden" id="fKind" value="' + (shift ? "shift" : "lesson") + '">';

  bindRepeatBox();

  // Konec se drží délky lekce – při posunu začátku se posune s ním.
  // Nová lekce startuje s hodinou, takže z 9:00 je automaticky 9:00–10:00.
  const fStart = $("fStart");
  const fEnd = $("fEnd");
  fStart.onchange = () => {
    const mins = minutesBetween(l.starts_at, l.ends_at) || 60;
    fEnd.value = addMinutesToTimeVal(fStart.value, mins);
  };

  if (!shift) bindStudentRows();
  $("fMode").onchange = (e) => swapRoomForMode(e.target.value);

  // „Tuhle a budoucí" má smysl jen u už založeného zápisu.
  const existing = !!state.openLessonId;
  $("detailDelete").classList.toggle("hidden", !existing);
  $("detailDeleteFuture").classList.toggle("hidden", !existing);
  $("detailFutureWrap").classList.toggle("hidden", !existing);
  $("detailFuture").checked = false;
  $("detailSaved").textContent = "";
}

// ---------- Opakování: naplánování na několik týdnů dopředu ----------
// Klasická lekce chodí každý týden ve stejný den a čas, takže se rovnou
// založí i další termíny. Mimořádná lekce je jednorázová – blok se schová.
//
// Úplně stejně se zapisuje LEKTOR U STOLU: kdo sedí v pondělí u matiky, sedí
// tam obvykle každé pondělí. Blok je proto společný pro obojí a liší se jen
// popisky – u směny se zakládají další stejné zápisy, ne lekce.

// Je v panelu rozdělaná směna, nebo lekce? Nese to skryté pole fKind, které
// vyplnilo tlačítko, kterým se formulář otevřel („+ Lekce" / „+ Lektor").
function formIsShift() {
  const k = $("fKind");
  return !!k && k.value === "shift";
}

// „1 termín / 2 termíny / 5 termínů"
function termWord(n) { return n === 1 ? "termín" : n >= 2 && n <= 4 ? "termíny" : "termínů"; }

function repeatBoxHtml(isNew, shift) {
  const interval =
    fieldHtml("Interval", '<select id="fEvery"><option value="1">každý týden</option><option value="2">ob týden</option></select>');
  const count = fieldHtml(shift ? "Počet dalších týdnů" : "Počet dalších lekcí",
    '<input type="number" id="fWeeks" min="1" max="52" value="8">');
  if (isNew) {
    return '<label class="check"><input type="checkbox" id="fSeries" checked> ' +
      (shift ? "Zapsat lektora rovnou i na další týdny" : "Naplánovat rovnou i další termíny") + "</label>" +
      '<div class="field-row" id="fSeriesOpts">' + count + interval + "</div>" +
      '<div class="role-note" id="fSeriesInfo"></div>';
  }
  // U už založeného zápisu se termíny přidávají zvlášť tlačítkem, ať se při
  // každém uložení úpravy nezaložila série znovu.
  return '<div class="field-row">' + count + interval + "</div>" +
    '<button type="button" id="fSeriesBtn" class="series-btn">' +
      (shift ? "Zapsat na další týdny" : "Naplánovat další termíny") + "</button>" +
    '<div class="role-note" id="fSeriesInfo"></div>';
}

function bindRepeatBox() {
  const box = $("repeatBox");
  if (!box) return;
  const type = $("fLessonType");
  // Směna žádný druh nemá, blok termínů je u ní vidět pořád. U lekce ho
  // schová přepnutí na „mimořádná – jednorázová".
  if (type && !formIsShift()) {
    type.onchange = () => {
      box.classList.toggle("hidden", type.value !== "regular");
      updateSeriesInfo();
    };
  }
  ["fWeeks", "fEvery", "fSeries", "fDate", "fStart", "fEnd"].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener("change", updateSeriesInfo);
  });
  const btn = $("fSeriesBtn");
  if (btn) btn.onclick = extendSeries;
  updateSeriesInfo();
}

const MAX_WEEKS = 52; // na víc týdnů dopředu se série nezakládá

// Termíny série: `weeks` termínů od data `first`, každý `everyWeeks`-tý týden
// (1 = každý týden, 2 = ob týden), v čase "15:00"–"16:00".
// Vrací [{ starts_at, ends_at }]; když konec není po začátku, vrací [].
function seriesTerms(first, timeFrom, timeTo, weeks, everyWeeks) {
  const parse = (hhmm) => { const [h, m] = String(hhmm || "").split(":").map(Number); return [h || 0, m || 0]; };
  const [sh, sm] = parse(timeFrom);
  const [eh, em] = parse(timeTo);
  if (eh * 60 + em <= sh * 60 + sm) return [];
  const step = Number(everyWeeks) > 0 ? Number(everyWeeks) : 1;
  const n = Math.max(1, Math.min(MAX_WEEKS, Number(weeks) || 1));
  const out = [];
  for (let i = 0; i < n; i++) {
    const day = new Date(first);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + i * step * 7);
    out.push({
      starts_at: new Date(day.getFullYear(), day.getMonth(), day.getDate(), sh, sm),
      ends_at: new Date(day.getFullYear(), day.getMonth(), day.getDate(), eh, em),
    });
  }
  return out;
}

// Popis série do hlášky: „každý týden ve středu 15:00–16:00, poslední 3. 11. 2026".
const DOW_IN = ["v neděli", "v pondělí", "v úterý", "ve středu", "ve čtvrtek", "v pátek", "v sobotu"];
function describeSeries(list, everyWeeks) {
  if (!list.length) return "";
  const d = list[0].starts_at, last = list[list.length - 1].starts_at;
  const t = (x) => pad(x.getHours()) + ":" + pad(x.getMinutes());
  return (Number(everyWeeks) === 2 ? "ob týden " : "každý týden ") + DOW_IN[d.getDay()] +
    " " + t(d) + "–" + t(list[0].ends_at) +
    ", poslední " + last.getDate() + ". " + (last.getMonth() + 1) + ". " + last.getFullYear();
}

// Termíny DALŠÍCH lekcí podle rozdělaného formuláře (ta první je ta v panelu).
function seriesFromForm() {
  if (!$("fWeeks") || !$("fDate") || !$("fDate").value) return [];
  const chk = $("fSeries");
  if (chk && !chk.checked) return [];
  const [y, mo, d] = $("fDate").value.split("-").map(Number);
  const step = Number($("fEvery").value) === 2 ? 2 : 1;
  const n = Math.max(0, Math.min(MAX_WEEKS, Number($("fWeeks").value) || 0));
  if (!n) return [];
  const first = new Date(y, mo - 1, d);
  first.setDate(first.getDate() + step * 7); // první termín NAVÍC, ne ten v panelu
  return seriesTerms(first, $("fStart").value, $("fEnd").value, n, step);
}

function updateSeriesInfo() {
  const box = $("fSeriesInfo");
  if (!box) return;
  const shift = formIsShift();
  const chk = $("fSeries");
  const opts = $("fSeriesOpts");
  if (opts && chk) opts.classList.toggle("hidden", !chk.checked);
  if (chk && !chk.checked) {
    box.textContent = shift ? "Zapíše se jen tenhle jeden den." : "Založí se jen tahle jedna lekce.";
    return;
  }

  const list = seriesFromForm();
  if (!list.length) {
    box.textContent = shift
      ? "Vyplňte datum, čas a počet dalších týdnů."
      : "Vyplňte datum, čas a počet dalších lekcí.";
    return;
  }
  const step = Number($("fEvery").value) === 2 ? 2 : 1;
  const kolik = "<b>" + list.length + " " + (shift ? termWord(list.length) : lessonWord(list.length)) + "</b>";
  const rytmus = escapeHtml(describeSeries(list, step));
  box.innerHTML = shift
    ? (chk ? "Kromě tohohle dne se lektor u stolu zapíše ještě na " : "Lektor se zapíše na ") +
      kolik + " – " + rytmus + ". Už zapsané termíny se přeskočí."
    : (chk ? "Kromě téhle lekce se založí ještě " : "Založí se ") +
      kolik + " – " + rytmus + ". Obsazené termíny se přeskočí.";
}

// Založí zadané termíny jako kopie lekce (nebo směny lektora u stolu).
// U lekcí přeskakuje kolize v místnosti, u směn už zapsané termíny.
// Rozvrh dotčených dnů se načte souběžně a termíny se založí jedním
// požadavkem – po jednom to u osmi týdnů dělalo čtyřicet požadavků za sebou.
// Projde buď celá dávka, nebo nic; neúspěch se hlásí jako přeskočené termíny.
async function createSeries(payload, list) {
  const shift = payload.kind === "shift";
  const rows = [];
  let skipped = 0;
  try {
    const days = await provider.getLessonsOfDays(list.map((t) => t.starts_at));
    list.forEach((t, i) => {
      const taken = shift
        ? sameShiftExists(days[i], payload.room_id, t.starts_at, payload.lector_name)
        : findConflict(days[i], payload.room_id, t.starts_at, t.ends_at, null);
      if (taken) { skipped++; return; }
      rows.push(Object.assign({}, payload, {
        starts_at: t.starts_at,
        ends_at: t.ends_at,
        status: "planned",   // kopie jsou vždy nepotvrzené
        done: false,
        // U směny se hvězdička „hlavní lektor dne" nese dál – kdo drží
        // pobočku v pondělí, drží ji obvykle každé pondělí. U lekce se
        // nepoužívá vůbec.
        is_lead: shift ? !!payload.is_lead : false,
        students: stripStudentFields(payload.students), // klienta zakládá jen první lekce
      }));
    });
    await provider.insertLessons(rows);
  } catch (e) {
    console.error(e);
    return { added: 0, skipped: list.length };
  }
  return { added: rows.length, skipped };
}

// Tlačítko „Naplánovat další termíny" / „Zapsat na další týdny" u už
// založeného zápisu (lekce i směny lektora u stolu).
async function extendSeries() {
  const shift = formIsShift();
  const list = seriesFromForm();
  if (!list.length) {
    toast(shift ? "Vyplňte počet dalších týdnů." : "Vyplňte počet dalších lekcí.");
    return;
  }
  const btn = $("fSeriesBtn");
  btn.disabled = true;
  const payload = readAdminForm(shift ? "shift" : "lesson");
  payload.students = stripStudentFields(payload.students);
  if (shift) {
    // Směna nemá žáka, předmět ani druh lekce – pole ve formuláři sice jsou,
    // ale schovaná, tak ať se do databáze nenesou prázdné zbytky.
    payload.student_names = "";
    payload.students = [];
    payload.subject = "";
    payload.lesson_type = null;
    payload.status = "planned";
    payload.done = false;
  }
  const r = await createSeries(payload, list);
  btn.disabled = false;
  await refresh();
  if (shift) {
    toast(r.added
      ? "Lektor zapsán na dalších " + r.added + " " + termWord(r.added) +
        (r.skipped ? " (" + r.skipped + " už bylo zapsáno dřív)" : "") + "."
      : "Nic se nepřidalo – všechny termíny už jsou zapsané.");
    return;
  }
  toast(r.added
    ? "Naplánováno " + r.added + " " + lessonWord(r.added) +
      (r.skipped ? ", " + r.skipped + " přeskočeno kvůli kolizi" : "") + "."
    : "Nic se nezaložilo – všechny termíny už jsou obsazené.");
}

// Kategorie klienta – stejné hodnoty používá kartotéka.
const CATEGORIES = ["ZŠ", "SŠ", "VŠ", "pracující", "dospělý"];
const PAY_METHODS = ["účet DR", "účet PoraDys", "účet jazykovka", "hotově"];

function findStudent(name) {
  const q = String(name || "").trim().toLowerCase();
  if (!q) return null;
  return state.students.find((s) => String(s.name || "").trim().toLowerCase() === q) || null;
}

// ---------- Žáci v lekci ----------
// Většina lekcí má jednoho žáka, skupinová jich má víc. Každý má ve formuláři
// svůj řádek s našeptávačem a pod ním, co o něm ví kartotéka (nebo pole pro
// založení nového klienta). Křížkem se řádek odebere, tlačítkem
// „+ Přidat dalšího žáka" přibude.
function studentRowHtml(name) {
  return '<div class="student-row">' +
    '<div class="sr-line">' +
      '<input type="text" class="f-student" list="studentsList" value="' + escapeHtml(name || "") + '">' +
      '<button type="button" class="sr-remove" title="Odebrat žáka z lekce">×</button>' +
    "</div>" +
    '<div class="student-info"></div>' +
  "</div>";
}
function studentRowsHtml(names) {
  return (names.length ? names : [""]).map(studentRowHtml).join("");
}

function bindStudentRows() {
  const box = $("fStudents");
  if (!box) return;
  box.querySelectorAll(".student-row").forEach(bindStudentRow);
  updateStudentRows();
  $("fAddStudent").onclick = () => {
    box.insertAdjacentHTML("beforeend", studentRowHtml(""));
    const row = box.lastElementChild;
    bindStudentRow(row);
    updateStudentRows();
    row.querySelector(".f-student").focus();
  };
}

function bindStudentRow(row) {
  const input = row.querySelector(".f-student");
  const show = () => renderStudentInfo(row.querySelector(".student-info"), input.value.trim());
  input.oninput = show;
  show();
  row.querySelector(".sr-remove").onclick = () => {
    row.remove();
    updateStudentRows();
  };
}

// Popisek „Žák" / „Žáci (3)"; křížek jen tam, kde je co odebírat.
function updateStudentRows() {
  const box = $("fStudents");
  if (!box) return;
  const count = box.querySelectorAll(".student-row").length;
  box.classList.toggle("single", count <= 1);
  $("fStudentsLabel").textContent = count > 1 ? "Žáci (" + count + ")" : "Žák";
}

// Žáci z formuláře: [{ name, fields }]. Prázdné řádky se přeskočí a stejný
// žák napsaný dvakrát se bere jednou. Známé jméno se přepíše na přesný tvar
// z kartotéky – „novák jan" by se jinak v databázi nespároval s „Novák Jan"
// a vznikla by druhá karta.
function readStudentsFromForm() {
  const seen = new Set();
  const out = [];
  document.querySelectorAll("#fStudents .student-row").forEach((row) => {
    const typed = row.querySelector(".f-student").value.trim();
    if (!typed) return;
    const known = findStudent(typed);
    const name = known ? known.name : typed;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ name, fields: known ? null : readNewStudentFields(row) });
  });
  return out;
}

// Kopie lekce (série, + Týden) klienta nezakládá – to udělala už ta první.
function stripStudentFields(list) {
  return list ? list.map((x) => ({ name: x.name, fields: null })) : undefined;
}

// Pod jménem žáka ukáže, co o klientovi ví kartotéka (telefon, ročník,
// kategorie). Když je jméno nové, rovnou nabídne doplnění těchto údajů –
// uloží se do kartotéky spolu s lekcí, aby se karta nemusela zakládat zvlášť.
function renderStudentInfo(box, name) {
  if (!box) return;
  if (!name) { box.innerHTML = ""; return; }

  const s = findStudent(name);
  if (s) {
    const bits = [
      s.phone ? "📞 " + s.phone : null,
      s.grade || null,
      s.category || null,
      s.payment_method ? "platí: " + s.payment_method : null,
    ].filter(Boolean);
    box.innerHTML = '<div class="si-known">' +
      (bits.length ? escapeHtml(bits.join(" · ")) : "V kartotéce zatím bez dalších údajů") +
      ' <span class="si-note">(z kartotéky)</span></div>';
    return;
  }

  const opts = (arr, cls, ph) =>
    '<select class="' + cls + '"><option value="">' + ph + "</option>" +
    arr.map((x) => '<option value="' + escapeHtml(x) + '">' + escapeHtml(x) + "</option>").join("") + "</select>";
  box.innerHTML =
    '<div class="si-new"><b>Nový klient</b> – doplňte, ať se rovnou založí i v kartotéce:' +
    '<div class="si-grid">' +
      opts(CATEGORIES, "sn-category", "kategorie…") +
      '<input type="text" class="sn-grade" placeholder="třída / ročník">' +
      '<input type="text" class="sn-phone" placeholder="telefon">' +
      opts(PAY_METHODS, "sn-pay", "způsob platby…") +
    "</div></div>";
}

// Údaje pro založení nového klienta z jednoho řádku žáka (null, když už
// v kartotéce je).
function readNewStudentFields(row) {
  const q = (cls) => row.querySelector("." + cls);
  if (!q("sn-category")) return null;
  return {
    category: q("sn-category").value || null,
    grade: q("sn-grade").value.trim() || null,
    phone: q("sn-phone").value.trim() || null,
    payment_method: q("sn-pay").value || null,
  };
}

function minutesBetween(a, b) {
  if (!a || !b) return 0;
  return Math.round((b - a) / 60000);
}
// "09:00" + 90 min => "10:30"
function addMinutesToTimeVal(hhmm, mins) {
  const [h, m] = String(hhmm).split(":").map(Number);
  const t = h * 60 + m + mins;
  return pad(Math.floor(t / 60) % 24) + ":" + pad(t % 60);
}

// Přečte rozdělaný formulář zpět do objektu (kvůli přepnutí typu bez ztráty dat).
function readAdminForm(kind) {
  const [y, mo, d] = $("fDate").value.split("-").map(Number);
  const students = $("fStudents") ? readStudentsFromForm() : [];
  const mk = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return new Date(y, mo - 1, d, h, m); };
  return {
    starts_at: mk($("fStart").value),
    ends_at: mk($("fEnd").value),
    room_id: $("fRoom").value,
    // Ořez mezer je nutnost, ne kosmetika: podle jména se páruje karta
    // lektora i klienta, takže „Novák " a „Novák" by v databázi byly dva
    // různí lidé a hodiny by se rozdělily na dvě půlky.
    student_names: students.map((x) => x.name).join(", "),
    students,
    lector_name: $("fLector").value.trim(),
    subject: $("fSubject") ? $("fSubject").value.trim() : "",
    mode: $("fMode") ? $("fMode").value : "offline",
    status: $("fStatus") ? $("fStatus").value : "planned",
    done: $("fDone") ? $("fDone").checked : false,
    is_lead: $("fLead") ? $("fLead").checked : false,
    description: $("fDesc").value,
    lesson_type: $("fLessonType") ? $("fLessonType").value : "regular",
    kind: kind,
  };
}

// Žáci v detailu lekce u lektora. U jednoho žáka jako dřív (žák, ročník,
// telefon), u skupiny každý žák na svém řádku i s telefonem. Údaje se u
// skupiny berou z kartotéky po jednom – pohled lesson_details je slepí do
// jednoho textu a prázdné hodnoty v něm vypadnou, takže by se k sobě
// nepřiřadily.
function telLink(phone) {
  return '<a href="tel:' + escapeHtml(String(phone).replace(/\s/g, "")) + '">' + escapeHtml(phone) + "</a>";
}
function lektorStudentsHtml(l) {
  const names = studentNamesFromText(l.student_names);
  if (names.length <= 1) {
    return metaRow("Žák", escapeHtml(l.student_names || "—")) +
      metaRow("Ročník", escapeHtml([l.student_grade, l.student_category].filter(Boolean).join(" · ") || "—")) +
      metaRow("Telefon", l.student_phone ? telLink(l.student_phone) : "—");
  }
  return metaRow("Žáci (" + names.length + ")", names.map((x) => {
    const s = findStudent(x);
    const lv = s ? [s.grade, s.category].filter(Boolean).join(" ") : "";
    return '<div class="group-student"><b>' + escapeHtml(x) + "</b>" +
      (lv ? " · " + escapeHtml(lv) : "") +
      (s && s.phone ? " · " + telLink(s.phone) : "") + "</div>";
  }).join(""));
}

// Formulář pro lektora (jen popis + potvrzení)
function renderLektorForm(l) {
  const room = roomById(l.room_id);
  $("detailTitle").textContent = l.student_names || "Lekce";
  $("detailBody").innerHTML =
    '<div class="role-note">Jako lektor můžeš zapsat poznámku a potvrdit, že lekce proběhla. Rozvrh mění administrátor.</div>' +
    lektorStudentsHtml(l) +
    metaRow("Předmět", escapeHtml(l.subject || "—")) +
    metaRow("Lektor", escapeHtml(l.lector_name || "—")) +
    metaRow("Místnost", room ? escapeHtml(room.name) : "—") +
    metaRow("Čas", fmtRange(l.starts_at, l.ends_at)) +
    metaRow("Režim", l.mode === "online" ? "Online" : "Osobní") +
    metaRow("Stav", STATUS_LABELS[l.status] || l.status) +
    '<label class="check"><input type="checkbox" id="fDone"' + (l.done ? " checked" : "") + "> Lekce proběhla (potvrzuji)</label>" +
    fieldHtml("Poznámka", '<textarea id="fDesc" placeholder="Např.: Procvičili jsme kvadratické rovnice, zadán domácí úkol…">' + escapeHtml(l.description || "") + "</textarea>");

  $("detailDelete").classList.add("hidden");
  $("detailDeleteFuture").classList.add("hidden");
  $("detailFutureWrap").classList.add("hidden");
  $("detailSaved").textContent = "";
}

function showPanel() {
  $("overlay").classList.remove("hidden");
  $("detailPanel").classList.remove("hidden");
}
function closeDetail() {
  state.openLessonId = null;
  $("overlay").classList.add("hidden");
  $("detailPanel").classList.add("hidden");
}

async function saveDetail() {
  const btn = $("detailSave");
  const saved = $("detailSaved");
  btn.disabled = true;
  try {
    let reloadStudents = null;
    if (isStaff()) {
      const kind = $("fKind").value;
      const shift = kind === "shift";
      const [sh, sm] = $("fStart").value.split(":").map(Number);
      const [eh, em] = $("fEnd").value.split(":").map(Number);
      const [y, mo, d] = $("fDate").value.split("-").map(Number);
      const starts = new Date(y, mo - 1, d, sh, sm);
      const ends = new Date(y, mo - 1, d, eh, em);
      if (ends <= starts) { saved.textContent = "Konec musí být po začátku."; btn.disabled = false; return; }
      const roomId = $("fRoom").value || null;
      if (shift && !roomId) { saved.textContent = "U lektora u stolu vyberte stůl."; btn.disabled = false; return; }
      if (shift && !$("fLector").value.trim()) {
        saved.textContent = "Vyplňte lektora."; btn.disabled = false; return;
      }
      // Kontrola překryvu: stejná místnost + překrývající se čas v daném dni.
      // Směny se nekontrolují – lekce mají uvnitř směny naopak vznikat.
      if (!shift) {
        const dayLessons = await provider.getLessons(starts);
        const conflict = findConflict(dayLessons, roomId, starts, ends, state.openLessonId);
        if (conflict) {
          saved.textContent = "Kolize: v této místnosti už je lekce " + fmtRange(conflict.starts_at, conflict.ends_at) + ".";
          btn.disabled = false;
          return;
        }
      }
      const students = shift ? [] : readStudentsFromForm();
      // Režim: u stolu ho určuje stůl (online stůl = online), bez stolu
      // volba Režim. Platí i pro zápis lektora – dřív byl vždycky osobní,
      // takže se lektor zapsaný v online rozvrhu objevil v osobním.
      const room = roomById(roomId);
      const mode = room && hasOnlineRooms() ? roomMode(room) : $("fMode").value;
      const payload = {
        kind,
        starts_at: starts,
        ends_at: ends,
        room_id: roomId,
        student_names: students.map((x) => x.name).join(", "),
        students,
        lector_name: $("fLector").value.trim(),
        subject: shift ? "" : $("fSubject").value.trim(),
        mode,
        status: shift ? "planned" : $("fStatus").value,
        done: shift ? false : $("fDone").checked,
        is_lead: shift ? $("fLead").checked : false,
        description: $("fDesc").value,
        lesson_type: shift ? null : $("fLessonType").value,
      };
      const isNewLesson = !state.openLessonId;
      // Původní podoba je potřeba až po uložení, tak si ji vezmeme teď.
      const orig = isNewLesson ? null : state.lessons.find((x) => x.id === state.openLessonId);
      const withFuture = !!orig && $("detailFuture").checked;
      await provider.saveLesson(payload, state.openLessonId);

      if (withFuture) {
        const r = await applyToFuture(orig, payload);
        toast(r.changed || r.skipped
          ? "Změněno i " + r.changed + " " + termWord(r.changed) + " dopředu" +
            (r.skipped ? ", " + r.skipped + " přeskočeno kvůli kolizi" : "") + "."
          : "Další termíny v příštím měsíci nejsou, změnil se jen tenhle.");
      }

      // Klasická (opakovaná) lekce i zápis lektora u stolu se rovnou
      // naplánují na několik týdnů dopředu – stejný den v týdnu i čas.
      // Jen u nově zakládaného záznamu; u stávajícího se termíny přidávají
      // tlačítkem v panelu.
      if (isNewLesson && (shift || payload.lesson_type === "regular")) {
        const list = seriesFromForm();
        if (list.length) {
          const r = await createSeries(payload, list);
          toast(shift
            ? "Lektor zapsán ještě na " + r.added + " " + termWord(r.added) + " dopředu" +
              (r.skipped ? " (" + r.skipped + " už bylo zapsáno dřív)" : "") + "."
            : "Naplánováno " + r.added + " " + lessonWord(r.added) + " dopředu" +
              (r.skipped ? ", " + r.skipped + " přeskočeno kvůli kolizi" : "") + ".");
        }
      }
      state.date = new Date(starts); // přepni na den lekce, ať je vidět
      if (mode !== state.modeFilter) setModeFilter(mode); // …i na její režim
      reloadStudents = loadStudents(); // v kartotéce mohl přibýt nový klient
    } else {
      const id = state.openLessonId;
      if (!id) return;
      const done = $("fDone").checked;
      const fields = { done, description: $("fDesc").value };
      const cur = state.lessons.find((x) => x.id === id);
      if (done && cur && cur.status === "planned") fields.status = "done";
      await provider.updateLessonFields(id, fields);
    }
    saved.textContent = "Uloženo ✓";
    await refresh(reloadStudents);
    closeDetail();
  } catch (e) {
    saved.textContent = "Chyba: " + (e.message || e);
    console.error(e);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Tuhle a budoucí ----------
// Lekce v databázi nenesou žádné číslo série, jsou to samostatné řádky. Série
// se proto pozná podle toho, co mají termíny společné: stejný druh zápisu,
// stůl, režim, den v týdnu, čas od–do, lektor a žáci. Díky tomu to funguje
// i pro všechno, co už v rozvrhu je. Odučené termíny se nikdy nemění ani
// nemažou – visí na nich hodiny lektora a kredit žáka.
const SERIES_EDIT_MONTHS = 1;   // úprava „i budoucí" sahá měsíc dopředu
const SERIES_DELETE_YEARS = 2;  // mazání „i budoucí" bere všechno, co je v rozvrhu

function hhmm(d) { return d.getHours() * 60 + d.getMinutes(); }

function sameSeries(a, b) {
  return (a.kind || "lesson") === (b.kind || "lesson") &&
    (a.room_id || null) === (b.room_id || null) &&
    (a.mode || "offline") === (b.mode || "offline") &&
    a.starts_at.getDay() === b.starts_at.getDay() &&
    hhmm(a.starts_at) === hhmm(b.starts_at) &&
    hhmm(a.ends_at) === hhmm(b.ends_at) &&
    String(a.lector_name || "").trim() === String(b.lector_name || "").trim() &&
    String(a.student_names || "") === String(b.student_names || "");
}

// Další neodučené termíny téže série po tomhle termínu, nejpozději do `until`.
async function futureSeries(base, until) {
  const from = new Date(base.starts_at.getTime() + 60000);
  const list = await provider.getRoomLessons(base.room_id, from, until);
  return list.filter((o) => o.id !== base.id && !o.done && sameSeries(base, o));
}

// Promítne úpravu jednoho termínu do dalších v následujícím měsíci. Předmět,
// poznámka a druh lekce se přepíšou jen tehdy, když je někdo opravdu změnil –
// jinak by jednorázová poznámka k jednomu termínu smazala ty ostatní.
async function applyToFuture(orig, payload) {
  const until = new Date(orig.starts_at);
  until.setMonth(until.getMonth() + SERIES_EDIT_MONTHS);
  const list = await futureSeries(orig, until);

  const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dayShift = Math.round((midnight(payload.starts_at) - midnight(orig.starts_at)) / 86400000);
  const changedField = (key, fallback) => (payload[key] || "") !== (orig[key] || "") ? payload[key] : fallback;
  const shift = (orig.kind || "lesson") === "shift";

  // Kam se který termín přesune.
  const moves = list.map((o) => {
    const place = (src) => {
      const d = new Date(o.starts_at);
      d.setDate(d.getDate() + dayShift);
      d.setHours(src.getHours(), src.getMinutes(), 0, 0);
      return d;
    };
    return { o, starts: place(payload.starts_at), ends: place(payload.ends_at) };
  });

  // Rozvrh cílových dnů se načte předem a souběžně, ne před každým termínem zvlášť.
  let days;
  try { days = await provider.getLessonsOfDays(moves.map((m) => m.starts)); }
  catch (e) { console.error(e); return { changed: 0, skipped: list.length }; }

  const cache = new Map(); // lektor i žáci jsou u všech termínů stejní
  let changed = 0, skipped = 0;
  for (let i = 0; i < moves.length; i++) {
    const { o, starts, ends } = moves[i];
    try {
      const others = days[i].filter((x) => x.id !== o.id);
      const clash = shift
        ? sameShiftExists(others, payload.room_id, starts, payload.lector_name)
        : findConflict(others, payload.room_id, starts, ends, null);
      if (clash) { skipped++; continue; }
      await provider.saveLesson({
        kind: o.kind || "lesson",
        starts_at: starts,
        ends_at: ends,
        room_id: payload.room_id,
        mode: payload.mode,
        lector_name: payload.lector_name,
        student_names: payload.student_names,
        students: stripStudentFields(payload.students),
        subject: changedField("subject", o.subject),
        description: changedField("description", o.description),
        lesson_type: changedField("lesson_type", o.lesson_type),
        is_lead: shift && payload.is_lead !== !!orig.is_lead ? payload.is_lead : !!o.is_lead,
        status: o.status,
        done: false,
      }, o.id, cache);
      // Načtené dny musí odpovídat tomu, co už je uložené: přesunutý termín
      // zmizí ze svého původního dne a objeví se v novém. Při posunu o týden
      // jde další termín přesně na místo, které tenhle právě uvolnil.
      const moved = Object.assign({}, o, { starts_at: starts, ends_at: ends, room_id: payload.room_id,
        mode: payload.mode, lector_name: payload.lector_name });
      days = days.map((d, k) => d.filter((x) => x.id !== o.id).concat(sameDay(moves[k].starts, starts) ? [moved] : []));
      changed++;
    } catch (e) { console.error(e); skipped++; }
  }
  return { changed, skipped };
}

function fmtDateShort(d) { return d.getDate() + ". " + (d.getMonth() + 1) + ". " + d.getFullYear(); }

async function deleteDetailFuture() {
  const id = state.openLessonId;
  const l = state.lessons.find((x) => x.id === id);
  if (!l) return;
  const saved = $("detailSaved");
  const btn = $("detailDeleteFuture");
  btn.disabled = true;
  try {
    const until = new Date(l.starts_at);
    until.setFullYear(until.getFullYear() + SERIES_DELETE_YEARS);
    const list = await futureSeries(l, until);
    const co = isShift(l) ? "tento zápis lektora u stolu" : "tuto lekci";
    const dalsi = list.length === 1 ? "další termín" : list.length <= 4 ? "další termíny" : "dalších termínů";
    if (!confirm(list.length
      ? "Smazat " + co + " a " + list.length + " " + dalsi + " (poslední " +
        fmtDateShort(list[list.length - 1].starts_at) + ")?\n\nOdučené termíny zůstanou."
      : "Žádné další budoucí termíny nejsou. Smazat jen " + co + "?")) return;

    await provider.deleteLessons([id].concat(list.map((o) => o.id)));
    await refresh();
    closeDetail();
    toast("Smazáno " + (1 + list.length) + " " + termWord(1 + list.length) + ".");
  } catch (e) {
    saved.textContent = "Chyba: " + (e.message || e);
    console.error(e);
  } finally {
    btn.disabled = false;
  }
}

async function deleteDetail() {
  const id = state.openLessonId;
  if (!id) return;
  if (!confirm("Opravdu smazat tuto lekci?")) return;
  try {
    await provider.deleteLesson(id);
    await refresh();
    closeDetail();
  } catch (e) {
    $("detailSaved").textContent = "Chyba: " + (e.message || e);
    console.error(e);
  }
}

// ---------- Export rozvrhu do Excelu (.csv, viz downloadCsv) ----------
async function exportSchedule() {
  if (!isStaff()) return;
  const choice = prompt("Stáhnout rozvrh jako Excel (.csv):\n\n1 = zobrazený den\n2 = celý týden\n3 = celý měsíc", "1");
  if (choice === null) return;
  const range = { 1: "den", 2: "tyden", 3: "mesic" }[choice.trim()];
  if (!range) { toast("Zadejte 1, 2 nebo 3."); return; }

  const btn = $("exportBtn");
  btn.disabled = true;
  try {
    const [from, to] = exportRange(range);
    // Do exportu jdou jen lekce – směny lektorů u stolu jsou provozní
    // poznámka k rozvrhu, ne odučená výuka, a v tabulce jen zavazely.
    const lessons = (await provider.getLessonsRange(from, to))
      .filter(isLesson)
      .sort((a, b) => a.starts_at - b.starts_at);

    const rows = lessons.map((l) => {
      const room = roomById(l.room_id);
      return [
        dayKey(l.starts_at),
        DAYS_FULL[l.starts_at.getDay()],
        fmtTime(l.starts_at),
        fmtTime(l.ends_at),
        (minutesBetween(l.starts_at, l.ends_at) / 60).toFixed(2).replace(".", ","),
        room ? room.name : "",
        l.student_names || "",
        l.student_phone || "",
        l.student_grade || "",
        l.student_category || "",
        l.subject || "",
        l.lector_name || "",
        l.mode === "online" ? "online" : "osobní",
        STATUS_LABELS[l.status] || l.status || "",
        l.done ? "ano" : "ne",
        l.description || "",
      ];
    });
    if (!rows.length) { toast("V tomto období nejsou žádné lekce."); return; }

    const cols = ["Datum", "Den", "Od", "Do", "Hodin", "Stůl / učebna", "Žák", "Telefon",
      "Třída / ročník", "Kategorie", "Předmět", "Lektor", "Režim", "Stav", "Odučeno", "Poznámka"];
    const name = "rozvrh-" + range + "-" + dayKey(state.date) + ".csv";
    downloadCsv(name, [cols].concat(rows));
    toast("Staženo " + rows.length + " řádků do " + name);
  } catch (e) {
    toast("Export selhal: " + (e.message || e));
    console.error(e);
  } finally {
    btn.disabled = false;
  }
}

// Období exportu jako [od, do) – načte se jedním dotazem.
function exportRange(range) {
  const d0 = new Date(state.date); d0.setHours(0, 0, 0, 0);
  if (range === "den") {
    const to = new Date(d0); to.setDate(to.getDate() + 1);
    return [d0, to];
  }
  if (range === "tyden") {
    const monday = new Date(d0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const to = new Date(monday); to.setDate(monday.getDate() + 7);
    return [monday, to];
  }
  return [
    new Date(d0.getFullYear(), d0.getMonth(), 1),
    new Date(d0.getFullYear(), d0.getMonth() + 1, 1),
  ];
}

// ---------- Konec dne: „Vše odučeno" (admin) ----------
// Šéfová to zmáčkne večer a odklikne tím celý den najednou. Bere lekce
// obou režimů (prezenční i online), ale jen ty naplánované – zrušené,
// nedostavené ani směny lektorů u stolu se nedotýká.
function pendingLessonsOfDay() {
  // Jen lekce se žákem. Zápisy bez žáka (VOLNO, Oběd, dostupnost lektora…)
  // by lektorovi připsaly hodiny – když se mají zaplatit (ADMINISTRATIVA),
  // potvrdí se ručně v detailu. Stejně to dělá odučení ve 21:00.
  return state.lessons.filter(
    (l) => isLesson(l) && !l.done && l.status !== "cancelled" && l.status !== "no_show" &&
      String(l.student_names || "").trim() !== ""
  );
}

async function markDayDone() {
  const pending = pendingLessonsOfDay();
  if (!pending.length) {
    toast("Všechny lekce tohoto dne už jsou odučené (nebo zrušené).");
    return;
  }
  const online = pending.filter((l) => l.mode === "online").length;
  if (!confirm(
    "Označit " + pending.length + " " + lessonWord(pending.length) + " dne " + fmtDateLong(state.date) +
    " jako odučené?" + (online ? "\n(Z toho " + online + " online – ty teď v rozvrhu nevidíte.)" : "") +
    "\n\nZapíšou se tím lektorům odpracované hodiny a žákům se strhne kredit."
  )) return;

  const btn = $("doneAllBtn");
  btn.disabled = true;
  // Naplánované lekce dostanou i stav „odučeno", ostatním se stav nemění.
  // Dvě hromadné změny místo jednoho požadavku na každou lekci.
  const planned = pending.filter((l) => l.status === "planned").map((l) => l.id);
  const others = pending.filter((l) => l.status !== "planned").map((l) => l.id);
  let ok = 0, failed = 0;
  for (const [ids, fields] of [[planned, { done: true, status: "done" }], [others, { done: true }]]) {
    if (!ids.length) continue;
    try { await provider.updateLessons(ids, fields); ok += ids.length; }
    catch (e) { console.error(e); failed += ids.length; }
  }
  btn.disabled = false;
  await refresh();
  toast("Odučeno: " + ok + " " + lessonWord(ok) + (failed ? ", " + failed + " se nepodařilo uložit" : "") + ".");
}

function lessonWord(n) { return n === 1 ? "lekci" : n >= 2 && n <= 4 ? "lekce" : "lekcí"; }

// ---------- Kopírování / vkládání (admin) ----------
function copySelection() {
  if (!isStaff() || !state.selection.size) return;
  state.clipboard = state.lessons
    .filter((l) => state.selection.has(l.id))
    .map((l) => ({
      room_id: l.room_id,
      sh: l.starts_at.getHours(), sm: l.starts_at.getMinutes(),
      eh: l.ends_at.getHours(), em: l.ends_at.getMinutes(),
      subject: l.subject, lector_name: l.lector_name,
      student_names: l.student_names, mode: l.mode, kind: l.kind || "lesson",
      lesson_type: l.lesson_type || "regular",
    }));
  toast("Zkopírováno " + state.clipboard.length + " lekcí. Přepni den a stiskni Ctrl/⌘+V.");
}

async function pasteClipboard() {
  if (!isStaff() || !state.clipboard.length) return;
  const dayLessons = await provider.getLessons(state.date);
  const placed = [...dayLessons]; // ať kolize hlídáme i mezi vkládanými
  const rows = [];
  let added = 0, skipped = 0;
  for (const t of state.clipboard) {
    const y = state.date.getFullYear(), mo = state.date.getMonth(), d = state.date.getDate();
    const starts = new Date(y, mo, d, t.sh, t.sm);
    const ends = new Date(y, mo, d, t.eh, t.em);
    if (t.kind !== "shift" && findConflict(placed, t.room_id, starts, ends, null)) { skipped++; continue; }
    rows.push({
      kind: t.kind || "lesson",
      starts_at: starts, ends_at: ends, room_id: t.room_id,
      student_names: t.student_names, lector_name: t.lector_name,
      subject: t.subject, mode: t.mode, lesson_type: t.lesson_type || "regular",
      status: "planned", done: false, description: "",
    });
    placed.push({ id: "tmp", room_id: t.room_id, starts_at: starts, ends_at: ends });
    added++;
  }
  const cache = new Map();
  await provider.preloadNames(cache);
  await provider.insertLessons(rows, cache);
  await refresh();
  toast("Vloženo " + added + (skipped ? ", přeskočeno " + skipped + " kvůli kolizi" : "") + ".");
}

async function deleteSelection() {
  if (!isStaff() || !state.selection.size) return;
  const n = state.selection.size;
  if (!confirm("Smazat vybrané lekce (" + n + ")?")) return;
  await provider.deleteLessons([...state.selection]);
  state.selection.clear();
  await refresh();
  toast("Smazáno " + n + " lekcí.");
}

function onKeyDown(e) {
  if (!isStaff()) return;
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return; // neruš psaní
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === "a") { e.preventDefault(); selectAllDay(); }
  else if (ctrl && e.key.toLowerCase() === "c") { e.preventDefault(); copySelection(); }
  else if (ctrl && e.key.toLowerCase() === "v") { e.preventDefault(); pasteClipboard(); }
  else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSelection(); }
  else if (e.key === "Escape") { state.selection.clear(); renderView(); }
}

// ---------- Protažení týdne (admin) ----------
// Zkopíruje všechny lekce z týdne, ve kterém je zobrazený den, do týdne
// následujícího. Zrušené lekce se nekopírují; kolize v cílovém týdnu se
// přeskočí. Kopie vzniknou jako naplánované (nepotvrzené).
async function extendWeekToNext() {
  if (!isStaff()) return;
  const monday = new Date(state.date);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7)); // pondělí týdne
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const fmtD = (d) => d.getDate() + ". " + (d.getMonth() + 1) + ".";
  if (!confirm("Zkopírovat pravidelné lekce z týdne " + fmtD(monday) + " – " + fmtD(sunday) +
    " do týdne následujícího?\n(Mimořádné a zrušené lekce se vynechají, kolize se přeskočí.)")) return;

  const btn = $("extendWeekBtn");
  btn.disabled = true;
  let added = 0, skipped = 0;
  try {
    // Oba týdny naráz: 14 souběžných dotazů místo 14 za sebou. Kopie se pak
    // založí jedním požadavkem, ne čtyřmi na každou lekci.
    const dayAt = (i) => { const d = new Date(monday); d.setDate(monday.getDate() + i); return d; };
    const week = await provider.getLessonsOfDays(Array.from({ length: 14 }, (_, i) => dayAt(i)));
    const rows = [];
    for (let i = 0; i < 7; i++) {
      const tgtDay = dayAt(i + 7);
      const placed = week[i + 7];
      for (const l of week[i]) {
        if (l.status === "cancelled") continue;
        // Mimořádná lekce je jednorázová – do dalšího týdne nepatří.
        if (isLesson(l) && l.lesson_type === "extra") continue;
        const starts = new Date(tgtDay); starts.setHours(l.starts_at.getHours(), l.starts_at.getMinutes(), 0, 0);
        const ends = new Date(tgtDay); ends.setHours(l.ends_at.getHours(), l.ends_at.getMinutes(), 0, 0);
        // Směny se kopírují taky (kdo u kterého stolu bývá). Nekolidují, tak
        // se u nich místo kolize hlídá jen to, jestli v cílovém dni už stejný
        // proužek není – třeba proto, že se lektor zapsal na několik týdnů
        // dopředu rovnou při zakládání.
        if (isShift(l)) {
          if (sameShiftExists(placed, l.room_id, starts, l.lector_name)) { skipped++; continue; }
        } else if (findConflict(placed, l.room_id, starts, ends, null)) { skipped++; continue; }
        rows.push({
          kind: l.kind || "lesson",
          starts_at: starts, ends_at: ends, room_id: l.room_id,
          student_names: l.student_names, lector_name: l.lector_name,
          subject: l.subject, mode: l.mode, lesson_type: l.lesson_type || "regular",
          status: "planned", done: false, description: "",
        });
        placed.push({ id: "tmp", room_id: l.room_id,
          starts_at: starts, ends_at: ends, kind: l.kind || "lesson", lector_name: l.lector_name });
        added++;
      }
    }
    const cache = new Map();
    await provider.preloadNames(cache);
    await provider.insertLessons(rows, cache);
    await refresh();
    toast("Do dalšího týdne zkopírováno " + added + " lekcí" +
      (skipped ? ", " + skipped + " přeskočeno kvůli kolizi" : "") + ".");
  } catch (e) {
    toast("Chyba při kopírování: " + (e.message || e));
    console.error(e);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Účty lektorů (admin) ----------
// Administrátor tu založí lektorovi přihlášení: vyplní jméno, e-mail a heslo,
// účet vznikne v Supabase Auth a v tabulce `profiles` se objeví řádek s rolí.
// Lektor se pak přihlásí úplně stejně jako kdokoli jiný.
//
// Proč to jde bez serveru: účet zakládá supabase-js metodou signUp, jenže ta
// by přihlášeného administrátora rovnou PŘEPSALA novým uživatelem. Proto se
// na to použije DRUHÝ klient s persistSession:false – ten si session nikam
// neuloží, takže administrátorovi jeho přihlášení zůstane.
//
// Roli, jméno a zámek účtu pak dopisuje UŽ přihlášený administrátor svým
// klientem; do profiles ho pustí politika prof_staff_update
// (viz migrace_ucty_lektoru.sql a migrace_role_auditor.sql).
const Accounts = {
  _signup: null,
  // Klient jen na zakládání účtů – nesmí sáhnout na uloženou session.
  _signupClient() {
    if (!this._signup) {
      this._signup = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
    }
    return this._signup;
  },
  async list() {
    const { data, error } = await db()
      .from("profiles")
      .select("id, name, email, role, active")
      .order("name");
    if (error) throw error;
    return data || [];
  },
  async create({ name, email, password, role }) {
    const { data, error } = await this._signupClient().auth.signUp({
      email, password, options: { data: { name } },
    });
    if (error) throw new Error(authErrorCz(error.message));
    const id = data && data.user && data.user.id;
    if (!id) throw new Error("Účet se nepodařilo založit – Supabase nevrátil uživatele.");

    // Supabase s zapnutým potvrzováním e-mailu vrátí uživatele bez session
    // a bez identit. Takový účet se do potvrzení odkazem NEPŘIHLÁSÍ, takže
    // je lepší to říct rovnou, než aby lektor marně zkoušel heslo.
    const needsConfirm = !data.session &&
      Array.isArray(data.user.identities) && data.user.identities.length === 0;

    // Řádek v profiles založil trigger on_auth_user_created (role 'lektor').
    // Jméno a případnou roli administrátora dopíšeme my.
    const c = db();
    const { error: e2 } = await c.from("profiles")
      .update({ name, email, role: role || "lektor", active: true }).eq("id", id);
    if (e2) throw new Error("Účet vznikl, ale nešlo dopsat roli: " + e2.message);

    // Karta lektora v tabulce `lectors` – z ní čte rozvrh i kartotéka
    // lektorů. Bez ní by se odpracované hodiny neměly kam počítat.
    if (role === "lektor") {
      const { error: e3 } = await c.from("lectors")
        .upsert({ name, email, active: true }, { onConflict: "name" });
      if (e3) console.error("Kartu lektora se nepodařilo založit:", e3);
    }
    return { needsConfirm };
  },
  async setActive(id, active) {
    const { error } = await db().from("profiles").update({ active }).eq("id", id);
    if (error) throw error;
  },
  // Smazat řádek v auth.users z prohlížeče nejde – veřejný klíč na to nemá
  // právo. Dělá to funkce delete_user_account v databázi (security definer),
  // která si sama ověří, kdo ji volá, a nepustí smazání posledního admina
  // ani vlastního účtu. Viz migrace_role_auditor.sql.
  async remove(id) {
    const { error } = await db().rpc("delete_user_account", { p_user: id });
    if (error) throw new Error(dbErrorCz(error));
  },
};

// Hlášky z `raise exception` chodí přes PostgREST jako message; funkce si je
// píše česky sama. Tohle jen odchytí případ, kdy funkce v databázi ještě není
// (nespuštěná migrace), aby uživatel nekoukal na "404" nebo anglickou hlášku.
function dbErrorCz(error) {
  if (isMissingFunction(error)) {
    return "Mazání účtů zatím není v databázi zapnuté – spusťte migrace_role_auditor.sql.";
  }
  return String((error && error.message) || error || "");
}

// Funkce v databázi opravdu chybí jen při téhle konkrétní chybě. Nestačí
// hledat „does not exist" – to napíše Postgres i při úplně jiném problému
// uvnitř funkce a uživatel by pak marně pouštěl migraci.
function isMissingFunction(error) {
  return !!error && (error.code === "PGRST202" || /Could not find the function/i.test(String(error.message || "")));
}

async function openUsers() {
  if (!isStaff()) return;
  $("usersModal").classList.remove("hidden");
  $("nuError").textContent = "";
  $("nuOk").textContent = "";

  // Auditor nesmí vyrobit administrátora – jinak by si obešel jediné omezení,
  // které má (kartotéku). Databáze to odmítne taky, ale ať tu volbu vůbec
  // nevidí a nediví se pak chybě.
  const adminOpt = document.querySelector('#nuRole option[value="admin"]');
  if (adminOpt) adminOpt.hidden = !isAdmin();
  if (!isAdmin() && $("nuRole").value === "admin") {
    $("nuRole").value = "lektor";
  }

  await renderUsers();
}

function closeUsers() {
  $("usersModal").classList.add("hidden");
}

async function renderUsers() {
  const body = $("usersBody");
  body.innerHTML = '<div class="placeholder">Načítám…</div>';
  try {
    const rows = await Accounts.list();
    if (!rows.length) {
      body.innerHTML = '<div class="placeholder">Zatím tu není žádný účet.</div>';
      return;
    }
    // Poznámka k poslednímu administrátorovi: hlídá ho databáze (funkce
    // delete_user_account a trigger profiles_guard_last_admin), ne tenhle
    // kód. Tady to ani nejde – abych se na cizí administrátorský řádek
    // dostal, musím být sám administrátor, takže jsme na světě vždycky dva.
    // Kdyby na to přece jen došlo, hláška z databáze vyskočí v toastu.
    let html = '<table class="users-table"><tr><th>Jméno</th><th>E-mail</th><th>Role</th><th></th></tr>';
    rows.forEach((r) => {
      const jeAdmin = r.role === "admin";
      const me = state.user && state.user.email === r.email;
      // Auditor na administrátorský účet sáhnout nesmí (databáze ho odmítne),
      // tak mu u něj tlačítka vůbec neukazujeme.
      const smim = !me && (isAdmin() || !jeAdmin);
      let akce;
      if (me) akce = '<span class="acts-note">to jste vy</span>';
      else if (!smim) akce = '<span class="acts-note">jen administrátor</span>';
      else {
        akce =
          '<button data-act="' + (r.active === false ? "on" : "off") + '" data-id="' + escapeHtml(r.id) + '">' +
            (r.active === false ? "Vrátit přístup" : "Zrušit přístup") + "</button>" +
          '<button class="danger" data-del="' + escapeHtml(r.id) +
            '" data-name="' + escapeHtml(r.name || r.email || "") + '">Smazat</button>';
      }

      html += '<tr class="' + (r.active === false ? "off" : "") + '">' +
        "<td>" + escapeHtml(r.name || "—") + (me ? " <b>(vy)</b>" : "") + "</td>" +
        "<td>" + escapeHtml(r.email || "—") + "</td>" +
        '<td><span class="role-tag ' + escapeHtml(r.role || "lektor") + '">' + escapeHtml(roleLabel(r.role)) + "</span>" +
          (r.active === false ? ' <span class="role-tag">bez přístupu</span>' : "") + "</td>" +
        '<td class="acts">' + akce + "</td></tr>";
    });
    body.innerHTML = html + "</table>";

    body.querySelectorAll("button[data-act]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          await Accounts.setActive(b.dataset.id, b.dataset.act === "on");
          await renderUsers();
        } catch (e) {
          b.disabled = false;
          toast("Nepovedlo se: " + (e.message || e));
        }
      };
    });

    body.querySelectorAll("button[data-del]").forEach((b) => {
      b.onclick = async () => {
        // Mazání účtu je nevratné, tak se na to zeptáme jménem.
        if (!confirm(
          "Opravdu smazat účet " + b.dataset.name + "?\n\n" +
          "Přihlášení zmizí nadobro a nejde vrátit. Odpracované hodiny a historie " +
          "lekcí zůstanou – karta lektora se jen odloží z nabídky.\n\n" +
          "Když chcete jen odebrat přístup, použijte „Zrušit přístup\"."
        )) return;
        b.disabled = true;
        try {
          await Accounts.remove(b.dataset.del);
          toast("Účet " + b.dataset.name + " byl smazán.");
          await renderUsers();
          await loadLectors();
        } catch (e) {
          b.disabled = false;
          toast("Nepovedlo se smazat: " + (e.message || e));
          console.error(e);
        }
      };
    });
  } catch (e) {
    body.innerHTML = '<div class="placeholder">Chyba: ' + escapeHtml(e.message || e) + "</div>";
    console.error(e);
  }
}

async function onCreateUser(e) {
  e.preventDefault();
  const err = $("nuError");
  const ok = $("nuOk");
  const btn = $("nuSubmit");
  err.textContent = ""; ok.textContent = "";

  const name = $("nuName").value.trim();
  const email = $("nuEmail").value.trim().toLowerCase();
  const password = $("nuPass").value;
  const role = $("nuRole").value;
  if (!name || !email || password.length < 8) {
    err.textContent = "Vyplňte jméno, e-mail a heslo aspoň o osmi znacích.";
    return;
  }
  // Databáze to odmítne taky (politika prof_staff_update), ale ať se uživatel
  // nedozví o zákazu až po tom, co se účet založí a nepůjde mu dopsat role.
  if (role === "admin" && !isAdmin()) {
    err.textContent = "Administrátorský účet smí založit jen jiný administrátor.";
    return;
  }

  btn.disabled = true;
  try {
    const res = await Accounts.create({ name, email, password, role });
    $("nuName").value = "";
    $("nuEmail").value = "";
    $("nuPass").value = "";
    ok.textContent = res.needsConfirm
      ? "Účet založen, ale čeká na potvrzení e-mailu (viz Supabase → Authentication → Email)."
      : "Účet " + email + " je založený – předejte lektorovi e-mail a heslo.";
    await renderUsers();
    await loadLectors();
  } catch (e2) {
    err.textContent = e2.message || String(e2);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Nastavení: barvy stolů a záloha dat ----------
function openSettings() {
  if (!isStaff()) return;
  renderRoomColors();
  $("backupBox").classList.toggle("hidden", !isAdmin()); // jsou v ní platby
  $("backupMsg").textContent = "";
  $("settingsModal").classList.remove("hidden");
}
function closeSettings() { $("settingsModal").classList.add("hidden"); }

// Barvy se nastavují pro režim, který je zrovna otevřený v rozvrhu.
function renderRoomColors() {
  $("colorsTitle").textContent =
    "Barvy stolů – " + (state.modeFilter === "online" ? "online výuka" : "osobní výuka");
  const grid = $("colorsGrid");
  grid.innerHTML = roomsForMode(state.modeFilter).map((r) =>
    '<label class="color-row"><input type="color" data-room="' + escapeHtml(r.id) + '" value="' + escapeHtml(r.color) + '">' +
    "<span>" + escapeHtml(r.name) + "</span></label>"
  ).join("");
  grid.querySelectorAll("input[type=color]").forEach((inp) => {
    inp.onchange = async () => {
      const room = roomById(inp.dataset.room);
      const prev = room.color;
      room.color = inp.value;
      renderView();
      try {
        await provider.setRoomColor(room.id, inp.value);
      } catch (e) {
        room.color = prev;
        inp.value = prev;
        renderView();
        toast("Barvu se nepodařilo uložit: " + (e.message || e));
      }
    };
  });
}

// Záloha je jeden soubor JSON se všemi daty. Skládá ji databáze (funkce
// export_snapshot), takže jsou všechny tabulky ze stejného okamžiku a nenarazí
// se na limit 1000 řádků na dotaz.
const Backup = {
  _err(error) {
    if (isMissingFunction(error)) return new Error("Zálohy zatím nejsou v databázi zapnuté – spusťte migrace_zalohy_oznaceni_oduceno.sql.");
    return new Error(String((error && error.message) || error));
  },
  async create() {
    const { data, error } = await db().rpc("export_snapshot");
    if (error) throw this._err(error);
    return data;
  },
  async restore(snapshot) {
    const { data, error } = await db().rpc("restore_snapshot", { p_snapshot: snapshot });
    if (error) throw this._err(error);
    return data;
  },
  download(snapshot, prefix) {
    const d = new Date();
    const name = prefix + "-" + dayKey(d) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + ".json";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: "application/json" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    return name;
  },
};

async function onBackupDownload() {
  const msg = $("backupMsg");
  const btn = $("backupDownload");
  btn.disabled = true;
  msg.textContent = "Připravuji zálohu…";
  try {
    msg.textContent = "Staženo: " + Backup.download(await Backup.create(), "poradys-zaloha");
  } catch (e) {
    msg.textContent = "Chyba: " + (e.message || e);
    console.error(e);
  } finally {
    btn.disabled = false;
  }
}

async function onBackupFile(ev) {
  const file = ev.target.files[0];
  ev.target.value = ""; // ať jde vybrat stejný soubor znovu
  if (!file) return;
  const msg = $("backupMsg");
  msg.textContent = "";
  try {
    let snap;
    try { snap = JSON.parse(await file.text()); }
    catch (e) { throw new Error("Soubor se nedá přečíst – není to záloha z PoraDys."); }
    if (!snap || snap.app !== "poradys-zaloha" || !snap.tables) throw new Error("Tohle není záloha z PoraDys.");

    const t = snap.tables;
    const kolik = (k) => (Array.isArray(t[k]) ? t[k].length : 0);
    const answer = prompt(
      "Obnovit zálohu z " + new Date(snap.created_at).toLocaleString("cs-CZ") + "?\n\n" +
      "Lekcí: " + kolik("lessons") + ", klientů: " + kolik("students") + ", lektorů: " + kolik("lectors") +
      ", plateb: " + kolik("payments") + ".\n\n" +
      "VŠECHNA současná data v rozvrhu a kartotékách se nahradí obsahem zálohy.\n" +
      "Přihlašovací účty se nemění. Současný stav se předtím sám stáhne do počítače.\n\n" +
      "Pro potvrzení napište OBNOVIT:"
    );
    if (answer === null) return;
    if (answer.trim().toUpperCase() !== "OBNOVIT") { msg.textContent = "Neobnovilo se – potvrzení nesouhlasilo."; return; }

    // Pojistka: bez kopie současného stavu se nesmí nic přepsat.
    msg.textContent = "Ukládám kopii současného stavu…";
    Backup.download(await Backup.create(), "poradys-pred-obnovou");
    msg.textContent = "Obnovuji…";
    await Backup.restore(snap);
    alert("Záloha je obnovená. Stránka se teď načte znovu.");
    location.reload();
  } catch (e) {
    msg.textContent = "Chyba: " + (e.message || e);
    console.error(e);
  }
}

// Jména lektorů do našeptávače u pole „Lektor" v detailu lekce. Odučené
// hodiny se párují podle jména, takže překlep = lektor, který v kartotéce
// lektorů má hodin míň, než odučil (a vedle něj přibyla druhá, prázdná karta).
async function loadLectors() {
  const dl = $("lectorsList");
  if (!dl) return;
  try {
    const { data } = await db()
      .from("lectors").select("name").eq("active", true).order("name");
    dl.innerHTML = (data || []).map((l) => '<option value="' + escapeHtml(l.name) + '">').join("");
  } catch (e) { console.error(e); }
}

// ---------- Přihlašovací obrazovka ----------
function showLogin() {
  $("loginScreen").classList.remove("hidden");
  $("loginPassword").value = "";
  $("loginError").textContent = "";
}
function hideLogin() { $("loginScreen").classList.add("hidden"); }

async function onLogin(e) {
  e.preventDefault();
  const err = $("loginError");
  err.textContent = "";
  const btn = $("loginBtn");
  btn.disabled = true;
  try {
    const user = await auth.signIn(
      $("loginEmail").value.trim(),
      $("loginPassword").value
    );
    hideLogin();
    await startApp(user);
  } catch (e2) {
    err.textContent = e2.message || String(e2);
  } finally {
    btn.disabled = false;
  }
}

async function onLogout() {
  // Odhlásit se musí jít vždycky a hned. Zneplatnění session na serveru jde
  // po síti a při uspaném projektu nebo výpadku se umí ZASEKNOUT (ne spadnout),
  // takže se na něj nečeká – pošle se a odpověď už uživatele nezajímá.
  // Rozhoduje clearLocalAuth(): co zmizí z prohlížeče, tím je odhlášeno.
  try { Promise.resolve(auth.signOut()).catch((e) => console.error(e)); }
  catch (e) { console.error(e); }
  clearLocalAuth();

  state.user = null;
  state.selection.clear();
  state.clipboard = [];
  state.lessons = [];
  state.students = [];

  // Za přihlašovací vrstvou nesmí zůstat viset otevřený panel s daty klienta.
  closeDetail();
  $("usersModal").classList.add("hidden");
  $("settingsModal").classList.add("hidden");
  $("viewContainer").innerHTML = "";
  renderUserBadge();

  showLogin();
}

function renderUserBadge() {
  const b = $("userBadge");
  if (!state.user) {
    b.textContent = "";
    $("adminHint").classList.add("hidden");
    return;
  }
  // V liště jen jméno; role je v tooltipu, ať „(administrátor)" nebere šířku.
  b.textContent = state.user.name;
  b.title = "Přihlášen jako " + roleLabel(state.user.role);
  $("adminHint").classList.toggle("hidden", !isStaff());
}

// ---------- Inicializace ----------
async function init() {
  $("loginForm").onsubmit = onLogin;
  $("logoutBtn").onclick = onLogout;

  const u = await auth.current();
  if (u) await startApp(u);
  else showLogin();
}

let _appWired = false;
async function startApp(user) {
  state.user = user;
  renderUserBadge();

  // Když se nepodaří načíst číselníky (uspaný projekt, výpadek sítě),
  // nesmí zůstat prázdná bílá stránka bez vysvětlení.
  try {
    [state.rooms] = await Promise.all([provider.getRooms(), loadStudents(), loadLectors()]);
  } catch (e) {
    console.error(e);
    $("viewContainer").innerHTML =
      '<div class="placeholder">Spojení s databází selhalo: ' + escapeHtml(e.message || e) +
      '<br><button id="bootRetry" class="primary-btn" style="margin-top:10px;padding:6px 14px;">Zkusit znovu</button></div>';
    $("bootRetry").onclick = () => location.reload();
    return;
  }

  if (!_appWired) {
    _appWired = true;
    const goRefresh = () => { clearSelection(); refresh(); };
    $("prevDay").onclick = () => { state.date.setDate(state.date.getDate() - 1); state.date = new Date(state.date); goRefresh(); };
    $("nextDay").onclick = () => { state.date.setDate(state.date.getDate() + 1); state.date = new Date(state.date); goRefresh(); };
    $("todayBtn").onclick = () => { state.date = new Date(); state.miniMonth = new Date(); goRefresh(); };
    // Jen skutečné přepínače pohledů! Ve .view-tabs sedí i tlačítko Odhlásit
    // a bez [data-view] mu tenhle řádek přepsal obsluhu na přepnutí pohledu –
    // odhlášení pak nedělalo nic (a shodilo state.view na undefined).
    document.querySelectorAll(".view-tabs button[data-view]").forEach((b) => {
      b.onclick = () => { state.view = b.dataset.view; clearSelection(); renderToolbar(); renderView(); };
    });
    $("overlay").onclick = closeDetail;
    $("detailClose").onclick = closeDetail;
    $("detailSave").onclick = saveDetail;
    $("detailDelete").onclick = deleteDetail;
    $("detailDeleteFuture").onclick = deleteDetailFuture;
    $("newLessonBtn").onclick = () => openCreate("lesson");
    $("newShiftBtn").onclick = () => openCreate("shift");
    $("doneAllBtn").onclick = markDayDone;
    $("selectAllBtn").onclick = selectAllDay;
    $("extendWeekBtn").onclick = extendWeekToNext;
    $("exportBtn").onclick = exportSchedule;

    const modeSel = $("modeSelect");
    modeSel.value = state.modeFilter;
    modeSel.onchange = () => {
      setModeFilter(modeSel.value);
      clearSelection();
      invalidateLayout(); // v druhém režimu můžou být jiné řádky se směnami
      renderRoomFilter(); // a jiné stoly
      renderView();
    };
    $("diagBtn").onclick = () => { location.href = "diagnostika.html" + location.search; };
    $("kartotekaBtn").onclick = () => { location.href = "kartoteka.html" + location.search; };
    $("lektoriBtn").onclick = () => { location.href = "kartoteka-lektori.html" + location.search; };
    $("usersBtn").onclick = openUsers;
    $("usersClose").onclick = closeUsers;
    $("newUserForm").onsubmit = onCreateUser;
    $("usersModal").onclick = (e) => { if (e.target.id === "usersModal") closeUsers(); };
    $("settingsBtn").onclick = openSettings;
    $("settingsClose").onclick = closeSettings;
    $("settingsModal").onclick = (e) => { if (e.target.id === "settingsModal") closeSettings(); };
    $("backupDownload").onclick = onBackupDownload;
    $("backupRestore").onclick = () => $("backupFile").click();
    $("backupFile").onchange = onBackupFile;

    // Při změně velikosti okna přepočítej výšku hodiny, ať se den pořád vejde.
    let _resizeT = null;
    window.addEventListener("resize", () => {
      clearTimeout(_resizeT);
      _resizeT = setTimeout(() => {
        if (state.view !== "den") return;
        invalidateLayout(); // po změně okna se výška hodiny přepočítá
        renderView();
      }, 150);
    });
    document.addEventListener("keydown", onKeyDown);
  }

  await refresh();
}

window.addEventListener("DOMContentLoaded", init);
