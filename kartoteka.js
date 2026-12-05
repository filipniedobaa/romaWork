// ---------------------------------------------------------------------------
// Kartotéka – klienti, platby a kredit hodin (nahrazuje Excel "KARTOTÉKA").
//
// Data: pohled student_credit + tabulky students a payments v Supabase.
// Čerpání kreditu plní databázové triggery z rozvrhu – kartotéka jen čte,
// co se odučilo, a zapisuje platby.
// Společné pomůcky ($, db, escapeHtml, fmtH, showToast…) jsou ve spolecne.js.
// ---------------------------------------------------------------------------

function balanceBand(b) { return b <= 0 ? "out" : b <= 3 ? "low" : "ok"; }
function balanceLabel(b) { return b <= 0 ? "NÍZKÝ KREDIT" : b <= 3 ? "dochází" : "ok"; }

const PAY_METHODS = ["účet DR", "účet PoraDys", "účet jazykovka", "hotově"];

// Typ klienta (řádek se podle něj tónuje; color = barva kolečka). Kontaktováno
// a problémový sem nepatří – jsou to samostatné sloupce, protože dřív jedno
// označení přepsalo druhé a z klienta online se stal jen „kontaktovaný".
const FLAGS = [
  { key: "", label: "— bez označení —", cls: "", color: "" },
  { key: "online", label: "online", cls: "fl-online", color: "#2563eb" },
  { key: "inperson", label: "osobně", cls: "fl-inperson", color: "#16a34a" },
  { key: "ending", label: "končí / odchází", cls: "fl-ending", color: "#6b7280" },
];
function flagInfo(key) { return FLAGS.find((f) => f.key === (key || "")) || FLAGS[0]; }

// <option> pro výběr označení; kolečko ● i text nese barvu daného označení.
function flagOptions(selected) {
  return FLAGS.map((f) => {
    const sel = f.key === (selected || "") ? " selected" : "";
    const style = f.color ? ' style="color:' + f.color + '"' : "";
    const txt = (f.key ? "● " : "") + f.label.replace("— bez označení —", "bez označení");
    return '<option value="' + f.key + '"' + sel + style + ">" + escapeHtml(txt) + "</option>";
  }).join("");
}

// ---------- Provider: SUPABASE ----------
const DbKt = {
  async list() {
    const { data, error } = await db().from("student_credit").select("*").order("name");
    if (error) throw error;
    return data.map((r) => ({ ...r, id: r.student_id }));
  },
  async getCard(id) {
    const c = db();
    const [st, cr, pay, att, cl] = await Promise.all([
      c.from("students").select("*").eq("id", id).single(),
      c.from("student_credit").select("*").eq("student_id", id).single(),
      c.from("payments").select("*").eq("student_id", id).order("paid_at", { ascending: false }),
      c.from("attendance").select("lessons(id, starts_at, ends_at, subject, done, status, lectors(name))").eq("student_id", id),
      c.from("credit_log").select("lesson_id, lesson_date, hours, subject").eq("student_id", id),
    ]);
    // Když se nenačte cokoli z toho, karta by ukázala neúplná čísla – radši chyba.
    for (const r of [st, pay, att, cl]) if (r.error) throw r.error;
    return { student: st.data, credit: cr.data, payments: pay.data || [], lessons: buildLessonHistory(att.data, cl.data) };
  },
  async saveStudent(fields, id) {
    const c = db();
    if (id) {
      const { error } = await c.from("students").update(fields).eq("id", id);
      if (error) throw dupNameError(error, fields.name);
      return id;
    }
    const { data, error } = await c.from("students").insert(fields).select("id").single();
    if (error) throw dupNameError(error, fields.name);
    return data.id;
  },
  async addPayment(p) {
    const { error } = await db().from("payments").insert(p);
    if (error) throw error;
  },
  async deletePayment(id) {
    const { error } = await db().from("payments").delete().eq("id", id);
    if (error) throw error;
  },
  // Smaže klienta úplně i s platbami, kreditem a testy (funkce delete_student).
  // dryRun = jen spočítá, co by zmizelo – do potvrzovacího okna.
  async deleteStudent(id, dryRun) {
    const { data, error } = await db().rpc("delete_student", { p_student: id, p_dry_run: !!dryRun });
    if (error) {
      // Jen tahle chyba znamená, že funkce chybí. Hledat „does not exist" nestačí:
      // Postgres to napíše i při jiném problému uvnitř funkce a hláška o migraci
      // pak schová skutečnou příčinu.
      const m = String(error.message || error);
      throw new Error(error.code === "PGRST202" || /Could not find the function/i.test(m)
        ? "Mazání zatím není v databázi zapnuté – spusťte migrace_smlouva_a_mazani.sql."
        : m);
    }
    return data || {};
  },
};

const kt = DbKt;

// Dvě karty se stejným jménem databáze nepustí (rozvrh páruje lekce podle
// jména a dvojí karta by dělila platby a hodiny). Srozumitelná hláška místo
// „duplicate key value violates unique constraint".
function dupNameError(error, name) {
  if (error && error.code === "23505") {
    // Nejčastěji je to bývalý klient, který se vrátil – v seznamu není vidět,
    // dokud se nezaškrtne „zobrazit i bývalé“ (tak vznikla dvojí karta Cabalové).
    const e = new Error("Klient „" + name + "“ už v kartotéce je – možná mezi bývalými " +
      "(zaškrtněte „zobrazit i bývalé“). Otevřete jeho kartu a přepněte ho na aktivního. " +
      "Pokud jde opravdu o jiného člověka, jméno odlište (třeba třídou: „" + name + " 7.B“).");
    e.duplicate = true;
    return e;
  }
  return error;
}

// ---------- Historie lekcí klienta ----------
// Celá historie bez omezení počtu. Dřív karta ukazovala jen 60 nejnovějších
// řádků a počítala mezi ně i lekce naplánované dopředu, takže u klienta
// s pravidelnou výukou starší měsíce z karty zmizely.
//
// Odučené hodiny se berou z credit_log – přesně z toho, z čeho databáze
// počítá „vyčerpáno" a zůstatek. Součet všech měsíců proto vždy sedí
// s číslem nahoře v kartě. Čerpání, jehož lekce už v rozvrhu není (roční
// úklid), se ukáže jako samostatný řádek, aby v součtu nic nechybělo.
function buildLessonHistory(attRows, creditRows) {
  const charged = new Map();   // lesson_id -> čerpané hodiny
  const orphans = [];          // čerpání bez lekce v rozvrhu
  (creditRows || []).forEach((c) => {
    if (c.lesson_id) charged.set(c.lesson_id, (charged.get(c.lesson_id) || 0) + Number(c.hours || 0));
    else orphans.push(c);
  });
  const now = Date.now();
  const seen = new Set();
  const out = [];
  (attRows || []).map((a) => a.lessons).filter(Boolean).forEach((l) => {
    if (seen.has(l.id)) return;
    seen.add(l.id);
    const start = new Date(l.starts_at);
    const ch = charged.has(l.id) ? charged.get(l.id) : 0;
    let state;
    if (ch > 0) state = l.status === "no_show" ? "nedostavil se – účtováno" : "odučeno";
    else if (l.status === "cancelled") state = "zrušeno";
    else if (l.status === "no_show") state = "nedostavil se";
    else if (start.getTime() > now) state = "naplánováno";
    else state = "zatím nepotvrzeno";
    out.push({
      date: start, time: fmtClock(start) + "–" + fmtClock(new Date(l.ends_at)),
      subject: l.subject || "—",
      lector: (l.lectors && l.lectors.name) || "—",
      hours: Math.round(((new Date(l.ends_at) - start) / 3600000) * 100) / 100,
      charged: ch, state,
    });
  });
  // Čerpání, jehož lekce v načteném rozvrhu není.
  (creditRows || []).forEach((c) => {
    if (c.lesson_id && seen.has(c.lesson_id)) return;
    const [y, m, d] = String(c.lesson_date).slice(0, 10).split("-").map(Number);
    out.push({
      date: new Date(y, m - 1, d), time: "",
      subject: c.subject || "—", lector: "—",
      hours: Number(c.hours || 0), charged: Number(c.hours || 0),
      state: "odučeno (starší lekce, v rozvrhu už není)",
    });
  });
  return out.sort((a, b) => b.date - a.date);
}

function fmtClock(d) { return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); }
function monthKeyOf(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0"); }
function monthKeyLabel(key) {
  const [y, m] = key.split("-").map(Number);
  return MONTHS[m - 1] + " " + y;
}
function paidDate(p) {
  const [y, m, d] = String(p.paid_at).slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d);
}

// Měsíce, které jde v kartě vybrat: všechny s lekcí nebo platbou + aktuální.
function cardMonths(card) {
  const set = new Set([monthKeyOf(new Date())]);
  card.lessons.forEach((l) => set.add(monthKeyOf(l.date)));
  card.payments.forEach((p) => set.add(monthKeyOf(paidDate(p))));
  return [...set].sort().reverse();
}

// Lekce a platby vybraného období ("all" = celá historie).
function cardPeriod(card, key) {
  const inP = (d) => key === "all" || monthKeyOf(d) === key;
  const lessons = card.lessons.filter((l) => inP(l.date));
  const payments = card.payments.filter((p) => inP(paidDate(p)));
  const sum = (arr, f) => Math.round(arr.reduce((s, x) => s + f(x), 0) * 100) / 100;
  return {
    lessons, payments,
    label: key === "all" ? "celá historie" : monthKeyLabel(key),
    usedH: sum(lessons, (l) => l.charged),
    doneCount: lessons.filter((l) => l.charged > 0).length,
    plannedH: sum(lessons.filter((l) => l.state === "naplánováno" || l.state === "zatím nepotvrzeno"), (l) => l.hours),
    paidH: sum(payments, (p) => Number(p.hours_credit || 0)),
    paidCzk: sum(payments, (p) => Number(p.amount_czk || 0)),
  };
}

function cardFileName(key) {
  const name = String((openCard.student && openCard.student.name) || "klient")
    .normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return "hodiny-" + name + "-" + (key === "all" ? "celkem" : key);
}

// Excel: jeden řádek = jedna lekce, dole součty a stav kreditu.
function exportCardCsv() {
  const key = cardMonth;
  const P = cardPeriod(openCard, key);
  const cr = openCard.credit || {};
  const lines = [["Datum", "Čas", "Předmět", "Lektor", "Délka (h)", "Stav", "Odučeno – čerpáno z kreditu (h)"]];
  P.lessons.slice().reverse().forEach((l) => lines.push([
    l.date.getDate() + ". " + (l.date.getMonth() + 1) + ". " + l.date.getFullYear(),
    l.time, l.subject, l.lector, fmtH(l.hours), l.state, fmtH(l.charged),
  ]));
  lines.push([]);
  lines.push(["Odučeno za období (" + P.label + ")", "", "", "", "", "", fmtH(P.usedH)]);
  if (P.payments.length) {
    lines.push([]);
    lines.push(["Platby v období", "", "", "", "Kredit (h)", "Způsob", "Částka Kč"]);
    P.payments.slice().reverse().forEach((p) => lines.push([
      fmtDateCz(p.paid_at), "", p.note || "", "", fmtH(p.hours_credit), p.method || "", Math.round(Number(p.amount_czk || 0)),
    ]));
  }
  lines.push([]);
  lines.push(["Stav kreditu k " + fmtDateCz(monthKeyOf(new Date()) + "-" + String(new Date().getDate()).padStart(2, "0")), "", "", "", "", "", ""]);
  lines.push(["Zaplaceno hodin celkem", "", "", "", "", "", fmtH(cr.paid_hours)]);
  lines.push(["Vyčerpáno hodin celkem", "", "", "", "", "", fmtH(cr.used_hours)]);
  lines.push(["Zůstatek hodin", "", "", "", "", "", fmtH(cr.balance_hours)]);
  downloadCsv(cardFileName(key) + ".csv", lines);
}

// Přehled k vytištění nebo uložení do PDF a poslání rodičům.
function printCardReport() {
  const key = cardMonth;
  const P = cardPeriod(openCard, key);
  const cr = openCard.credit || {};
  const s = openCard.student || {};
  const td = (v, cls) => "<td" + (cls ? ' class="' + cls + '"' : "") + ">" + escapeHtml(v) + "</td>";
  let rowsHtml = "";
  P.lessons.slice().reverse().forEach((l) => {
    rowsHtml += "<tr>" + td(l.date.getDate() + ". " + (l.date.getMonth() + 1) + ". " + l.date.getFullYear()) +
      td(l.time) + td(l.subject) + td(l.lector) + td(l.state) + td(fmtH(l.charged), "num") + "</tr>";
  });
  let payHtml = "";
  if (P.payments.length) {
    payHtml = "<h3>Platby v období</h3><table><tr><th>Datum</th><th>Způsob</th><th>Poznámka</th>" +
      '<th class="num">Kredit (h)</th><th class="num">Částka Kč</th></tr>' +
      P.payments.slice().reverse().map((p) => "<tr>" + td(fmtDateCz(p.paid_at)) + td(p.method || "") + td(p.note || "") +
        td(fmtH(p.hours_credit), "num") + td(Math.round(Number(p.amount_czk || 0)).toLocaleString("cs-CZ"), "num") + "</tr>").join("") +
      "</table>";
  }
  $("printArea").innerHTML =
    '<div class="pr-head"><div class="pr-brand">PoraDys – doučování Kladno</div>' +
    "<h2>Přehled hodin: " + escapeHtml(s.name || "") + "</h2>" +
    '<div class="pr-sub">Období: ' + escapeHtml(P.label) + " · vytištěno " + escapeHtml(fmtDateCz(monthKeyOf(new Date()) + "-" + String(new Date().getDate()).padStart(2, "0"))) + "</div></div>" +
    (rowsHtml
      ? '<table><tr><th>Datum</th><th>Čas</th><th>Předmět</th><th>Lektor</th><th>Stav</th><th class="num">Odučeno (h)</th></tr>' +
        rowsHtml + '<tr class="sum"><td colspan="5">Odučeno celkem za období</td><td class="num">' + fmtH(P.usedH) + "</td></tr></table>"
      : "<p>V tomto období nejsou žádné lekce.</p>") +
    payHtml +
    '<h3>Stav kreditu k dnešnímu dni</h3><table class="pr-credit">' +
    "<tr><td>Zaplaceno hodin celkem</td><td class=\"num\">" + fmtH(cr.paid_hours) + "</td></tr>" +
    "<tr><td>Vyčerpáno hodin celkem</td><td class=\"num\">" + fmtH(cr.used_hours) + "</td></tr>" +
    '<tr class="sum"><td>Zbývá hodin</td><td class="num">' + fmtH(cr.balance_hours) + "</td></tr></table>";
  window.print();
}

// ---------- Stav ----------
let rows = [];          // řádky přehledu (student_credit)
let openId = null;      // id otevřené karty (null = nový klient)
let openCard = null;    // načtená karta
let cardMonth = null;   // měsíc vybraný v kartě („2026-11", nebo "all" = celá historie)

// ---------- Přehled (TOTAL) ----------
function visibleRows() {
  const q = $("ktSearch").value.trim().toLowerCase();
  const former = $("ktShowFormer").checked;
  return rows
    .filter((r) => former || r.status !== "former")
    .filter((r) => !q || (r.name || "").toLowerCase().includes(q) || (r.phone || "").includes(q));
}

// Souhrny peněz podle způsobu platby (kolik klientů + kolik Kč).
// Kliknutím na kartu se pod ní rozbalí seznam klientů, kteří tak platí –
// stejných, ze kterých je součet na kartě (hledání, „zobrazit i bývalé"),
// jinak by se číslo na kartě a v rozpisu rozcházelo.
let openMethod = null; // rozkliknutý způsob platby (null = nic)

function czkFmt(n) { return Math.round(n).toLocaleString("cs-CZ") + " Kč"; }

// Kolik peněz klientovi dlužíme: zaplacené a zatím neodučené hodiny × cena
// hodiny. Platba o 2 hodinách částku zvedne o 2× cenu, odučená hodina ji
// o jednu cenu sníží. Klient, který jede na dluh, ji snižuje taky.
function owedCzk(r) { return Number(r.balance_hours || 0) * Number(r.price_hour || 0); }
function clientWord(n) { return plural(n, "klient", "klienti", "klientů"); }

function renderMoney() {
  const vis = visibleRows();
  const totalCzk = vis.reduce((s, r) => s + owedCzk(r), 0);
  // Bez ceny za hodinu nejde hodiny převést na peníze – ať je to vidět.
  const noPrice = vis.filter((r) => Number(r.balance_hours) && !Number(r.price_hour)).length;
  const groups = {};
  vis.forEach((r) => {
    const m = r.payment_method || "(neuvedeno)";
    const g = groups[m] || (groups[m] = { count: 0, czk: 0 });
    g.count++; g.czk += owedCzk(r);
  });
  const order = PAY_METHODS.concat(Object.keys(groups).filter((m) => !PAY_METHODS.includes(m)));

  let html = '<div class="mcard total" title="Kolik peněz dlužíme klientům: zaplacené a zatím neodučené hodiny × cena hodiny.">' +
    '<div class="m-label">Celkem zaplaceno</div>' +
    '<div class="m-czk">' + czkFmt(totalCzk) + '</div><div class="m-cnt">' + vis.length + " " + clientWord(vis.length) +
    (noPrice ? ' · <span style="color:#c62828;font-weight:600;">' + noPrice + " bez ceny</span>" : "") + "</div></div>";
  order.forEach((m) => {
    const g = groups[m];
    if (!g) return;
    html += '<div class="mcard clickable' + (openMethod === m ? " open" : "") + '" data-method="' + escapeHtml(m) + '">' +
      '<div class="m-label">' + escapeHtml(m) + "</div>" +
      '<div class="m-czk">' + czkFmt(g.czk) + '</div>' +
      '<div class="m-cnt">' + g.count + " " + clientWord(g.count) + ' <span class="m-caret">' + (openMethod === m ? "▾" : "▸") + "</span></div></div>";
  });
  $("ktMoney").innerHTML = html;

  $("ktMoney").querySelectorAll("[data-method]").forEach((el) => {
    el.onclick = () => {
      openMethod = openMethod === el.dataset.method ? null : el.dataset.method;
      renderMoney();
    };
  });
  renderMethodDetail();
}

// Rozpis klientů pod kartami, seřazení podle jména.
function renderMethodDetail() {
  const box = $("ktMethodDetail");
  if (!openMethod) { box.innerHTML = ""; box.classList.add("hidden"); return; }

  const list = visibleRows()
    .filter((r) => (r.payment_method || "(neuvedeno)") === openMethod)
    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "cs"));

  const sumCzk = list.reduce((s, r) => s + owedCzk(r), 0);
  let html = '<div class="md-head"><b>' + escapeHtml(openMethod) + "</b> · " +
    list.length + " " + clientWord(list.length) + " · zaplaceno " + czkFmt(sumCzk) +
    '<button id="mdClose">Zavřít</button></div>';

  if (!list.length) {
    html += '<div style="font-size:12.5px;color:#999;padding:6px 2px;">Tímto způsobem teď neplatí žádný z vybraných klientů.</div>';
  } else {
    html += '<table class="md-table"><tr><th>Klient</th><th>Telefon</th><th>Předměty</th><th>Lektor/ka</th>' +
      '<th class="num">Zaplaceno</th><th class="num">Zůstatek h</th><th></th></tr>' +
      list.map((r) => {
        const band = balanceBand(Number(r.balance_hours));
        return '<tr data-open="' + r.id + '"><td><b>' + escapeHtml(r.name) + "</b></td>" +
          "<td>" + escapeHtml(r.phone) + "</td>" +
          "<td>" + escapeHtml(r.subjects) + "</td>" +
          "<td>" + escapeHtml(r.lector_name) + "</td>" +
          '<td class="num">' + czkFmt(owedCzk(r)) + "</td>" +
          '<td class="num"><b>' + fmtH(r.balance_hours) + "</b></td>" +
          '<td><span class="chip-credit ' + band + '">' + balanceLabel(Number(r.balance_hours)) + "</span></td></tr>";
      }).join("") + "</table>";
  }

  box.innerHTML = html;
  box.classList.remove("hidden");
  $("mdClose").onclick = () => { openMethod = null; renderMoney(); };
  box.querySelectorAll("[data-open]").forEach((tr) => {
    tr.onclick = () => openCardPanel(tr.dataset.open);
  });
}

// Přepínač v řádku klienta: kontaktováno (fialové ✓), problémový (červený !).
const MARKS = {
  contacted: { glyph: "✓", title: "Kontaktováno – kliknutím přepnete" },
  problem: { glyph: "!", title: "Problémový klient – kliknutím přepnete" },
};
function markBtn(key, on) {
  return '<button type="button" class="mark-btn m-' + key + (on ? " on" : "") + '" data-mark="' + key +
    '" title="' + MARKS[key].title + '">' + MARKS[key].glyph + "</button>";
}

function renderTable() {
  const vis = visibleRows();
  const low = vis.filter((r) => r.balance_hours <= 0).length;
  $("ktSummary").innerHTML =
    "<b>" + vis.length + "</b> klientů" +
    (low ? ' · <span style="color:#c62828;font-weight:600;">' + low + "× nízký kredit</span>" : "");
  renderMoney();

  const tb = $("ktBody");
  tb.innerHTML = "";
  if (!vis.length) {
    tb.innerHTML = '<tr><td colspan="15" style="color:#999;padding:18px;">Žádní klienti. Založte prvního tlačítkem „+ Nový klient".</td></tr>';
    return;
  }
  vis.forEach((r) => {
    const tr = document.createElement("tr");
    const classes = [];
    if (r.status === "former") classes.push("former");
    if (r.flag) classes.push("row-" + r.flag);
    tr.className = classes.join(" ");
    const band = balanceBand(Number(r.balance_hours));
    const fc = flagInfo(r.flag).color;
    const flagSel = '<select class="flag-select" data-id="' + r.id + '"' +
      (fc ? ' style="color:' + fc + ';font-weight:600"' : "") + ">" + flagOptions(r.flag) + "</select>";
    tr.innerHTML =
      "<td><b>" + escapeHtml(r.name) + "</b></td>" +
      "<td>" + escapeHtml(r.phone) + "</td>" +
      "<td>" + escapeHtml(r.category) + "</td>" +
      "<td>" + escapeHtml(r.grade) + "</td>" +
      "<td>" + escapeHtml(r.subjects) + "</td>" +
      "<td>" + escapeHtml(r.lector_name) + "</td>" +
      '<td class="num">' + (r.price_hour ? Math.round(r.price_hour) : "") + "</td>" +
      "<td>" + escapeHtml(r.payment_method) + "</td>" +
      '<td class="flag-cell">' + flagSel + "</td>" +
      '<td class="mark-cell">' + markBtn("contacted", r.contacted) + "</td>" +
      '<td class="mark-cell">' + markBtn("problem", r.problem) + "</td>" +
      '<td class="num">' + fmtH(r.paid_hours) + "</td>" +
      '<td class="num">' + fmtH(r.used_hours) + "</td>" +
      '<td class="num"><b>' + fmtH(r.balance_hours) + "</b></td>" +
      // U bývalého klienta je místo stavu kreditu tlačítko na vrácení mezi aktivní.
      "<td>" + (r.status === "former"
        ? '<button class="reactivate" data-reactivate="' + r.id + '" title="Vrátit klienta mezi aktivní">↩ aktivovat</button>'
        : '<span class="chip-credit ' + band + '">' + balanceLabel(Number(r.balance_hours)) + "</span>") + "</td>";
    tr.onclick = (e) => {
      if (e.target.closest(".flag-select") || e.target.closest(".reactivate") || e.target.closest(".mark-btn")) return;
      openCardPanel(r.id);
    };
    const reBtn = tr.querySelector(".reactivate");
    if (reBtn) reBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm("Vrátit klienta " + r.name + " mezi aktivní?")) return;
      reBtn.disabled = true;
      try {
        await kt.saveStudent({ status: "active" }, r.id);
        r.status = "active";
        renderTable();
      } catch (err) {
        reBtn.disabled = false;
        alert("Změna se nepodařila: " + (err.message || err));
      }
    };
    tr.querySelectorAll(".mark-btn").forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const key = btn.dataset.mark;
        const val = !r[key];
        btn.disabled = true;
        try {
          await kt.saveStudent({ [key]: val }, r.id);
          r[key] = val;
          btn.classList.toggle("on", val);
        } catch (err) { alert("Změnu se nepodařilo uložit: " + (err.message || err)); }
        finally { btn.disabled = false; }
      };
    });
    const sel = tr.querySelector(".flag-select");
    sel.onclick = (e) => e.stopPropagation();
    sel.onchange = async (e) => {
      e.stopPropagation();
      const val = sel.value;
      try {
        await kt.saveStudent({ flag: val || null }, r.id);
        r.flag = val;
        tr.className = [r.status === "former" ? "former" : "", val ? "row-" + val : ""].filter(Boolean).join(" ");
        const c = flagInfo(val).color;
        sel.style.color = c || "";
        sel.style.fontWeight = c ? "600" : "";
      } catch (err) { alert("Označení se nepodařilo uložit: " + (err.message || err)); }
    };
    tb.appendChild(tr);
  });
}

async function refreshList() {
  try {
    rows = await kt.list();
  } catch (e) {
    console.error(e);
    alert("Načtení kartotéky selhalo: " + (e.message || e));
    rows = [];
  }
  renderTable();
}

// ---------- Karta klienta ----------
function methodOptions(sel) {
  return '<option value="">—</option>' + PAY_METHODS.map((m) =>
    '<option value="' + m + '"' + (m === (sel || "") ? " selected" : "") + ">" + m + "</option>").join("") +
    (sel && !PAY_METHODS.includes(sel) ? '<option value="' + escapeHtml(sel) + '" selected>' + escapeHtml(sel) + "</option>" : "");
}

async function openCardPanel(id) {
  openId = id;
  cardMonth = monthKeyOf(new Date());
  if (id) {
    try { openCard = await kt.getCard(id); }
    catch (e) { alert("Kartu se nepodařilo načíst: " + (e.message || e)); return; }
  } else {
    openCard = { student: { status: "active" }, credit: null, payments: [], lessons: [] };
  }
  renderCard();
  $("overlay").classList.remove("hidden");
  $("cardPanel").classList.remove("hidden");
}

function closeCard() {
  openId = null; openCard = null;
  $("overlay").classList.add("hidden");
  $("cardPanel").classList.add("hidden");
}

function renderCard() {
  const s = openCard.student || {};
  const cr = openCard.credit;
  $("cardTitle").textContent = openId ? s.name : "Nový klient";

  // Stav kreditu (celá šířka nahoře)
  let stateHtml = "";
  if (cr) {
    const band = balanceBand(Number(cr.balance_hours));
    stateHtml = '<div class="kt-state">' +
      '<div class="box"><div class="v">' + fmtH(cr.paid_hours) + '</div><div class="k">zaplaceno hodin</div></div>' +
      '<div class="box"><div class="v">' + fmtH(cr.used_hours) + '</div><div class="k">vyčerpáno hodin</div></div>' +
      '<div class="box bal-' + band + '"><div class="v">' + fmtH(cr.balance_hours) + '</div><div class="k">ZŮSTATEK (kredit)</div></div>' +
      "</div>";
  }

  // Údaje klienta – mřížka 2×N, aby popisky i políčka byly v jedné rovině
  // (u flexu se pole rozjela, když měl jeden popisek dva řádky).
  let fieldsHtml = '<div class="card-fields">' +
    fieldHtml("Jméno *", inp("kName", s.name)) +
    fieldHtml("Telefon", inp("kPhone", s.phone)) +
    fieldHtml("Kategorie", inp("kCategory", s.category, "ZŠ / SŠ…")) +
    fieldHtml("Třída / ročník", inp("kGrade", s.grade)) +
    fieldHtml("Předměty", inp("kSubjects", s.subjects, "např. ČJ, MAT")) +
    fieldHtml("Lektor/ka", inp("kLector", s.lector_name)) +
    fieldHtml("Cena Kč/hod", '<input type="number" id="kPrice" value="' + (s.price_hour || "") + '">') +
    fieldHtml("Způsob platby", '<select id="kMethod">' + methodOptions(s.payment_method) + "</select>") +
    fieldHtml("Stav", '<select id="kStatus"><option value="active"' + (s.status !== "former" ? " selected" : "") + '>aktivní</option><option value="former"' + (s.status === "former" ? " selected" : "") + ">bývalý</option></select>") +
    fieldHtml("Označení", '<select id="kFlag">' + flagOptions(s.flag) + "</select>") +
    '<div class="field check-field"><label class="check"><input type="checkbox" id="kContacted"' +
      (s.contacted ? " checked" : "") + "> Kontaktováno</label></div>" +
    '<div class="field check-field"><label class="check"><input type="checkbox" id="kProblem"' +
      (s.problem ? " checked" : "") + "> Problémový</label></div>" +
    fieldHtml("Poznámka", inp("kNote", s.note)) +
    "</div>";

  // Platby + Výuka (pravý sloupec)
  let payHtml = '<div class="kt-section-h">Platby</div>';
  if (openId) {
    if (openCard.payments.length) {
      payHtml += '<table class="pay-table"><tr><th>Termín</th><th class="num">Částka Kč</th><th class="num">Kredit h</th><th>Způsob</th><th></th></tr>';
      openCard.payments.forEach((p) => {
        payHtml += "<tr><td>" + fmtDateCz(p.paid_at) + (p.note ? ' <span style="color:#999">(' + escapeHtml(p.note) + ")</span>" : "") + "</td>" +
          '<td class="num">' + Math.round(p.amount_czk).toLocaleString("cs-CZ") + "</td>" +
          '<td class="num">' + fmtH(p.hours_credit) + "</td>" +
          "<td>" + escapeHtml(p.method) + "</td>" +
          '<td><button data-payid="' + p.id + '">Smazat</button></td></tr>';
      });
      payHtml += "</table>";
    } else {
      payHtml += '<span style="font-size:12px;color:#999;">Zatím žádné platby.</span>';
    }
    payHtml += '<div class="pay-form">' +
      '<input type="date" id="pDate" value="' + new Date().toISOString().slice(0, 10) + '">' +
      '<input type="number" id="pAmount" placeholder="Částka Kč">' +
      '<input type="number" id="pHours" placeholder="Kredit hodin" step="0.5">' +
      '<select id="pMethod">' + methodOptions(s.payment_method) + "</select>" +
      '<input type="text" id="pNote" placeholder="Poznámka">' +
      '<button id="pAdd" style="background:var(--accent);color:#fff;border:1px solid var(--accent);border-radius:5px;font-weight:600;cursor:pointer;">Přidat platbu</button>' +
      "</div>";
  }

  // Odučené hodiny se počítají výhradně z rozvrhu (potvrzené lekce) – ručně
  // se nepřidávají, aby čísla v kartě vždy odpovídala tomu, co se doopravdy
  // odučilo. Oprava se dělá u konkrétní lekce v rozvrhu.
  // Lekce po měsících: šipkami nebo výběrem se přepíná měsíc, „celá historie"
  // ukáže všechno. Vpravo u lekce jsou hodiny, které čerpaly kredit; lekce,
  // které kredit nečerpaly (naplánované, zrušené…), mají délku šedě.
  let lessonsHtml = '<div class="kt-section-h">Lekce a odučené hodiny</div>';
  if (openId) {
    const months = cardMonths(openCard);
    if (cardMonth !== "all" && !months.includes(cardMonth)) cardMonth = months[0];
    const P = cardPeriod(openCard, cardMonth);
    const idx = months.indexOf(cardMonth);
    lessonsHtml += '<div class="lm-nav">' +
      '<button id="lmPrev" title="Předchozí měsíc"' + (cardMonth === "all" || idx >= months.length - 1 ? " disabled" : "") + ">‹</button>" +
      '<select id="lmSel"><option value="all"' + (cardMonth === "all" ? " selected" : "") + ">Celá historie</option>" +
      months.map((k) => '<option value="' + k + '"' + (k === cardMonth ? " selected" : "") + ">" + monthKeyLabel(k) + "</option>").join("") +
      "</select>" +
      '<button id="lmNext" title="Další měsíc"' + (cardMonth === "all" || idx <= 0 ? " disabled" : "") + ">›</button>" +
      '<span style="flex:1"></span>' +
      '<button id="lmCsv" title="Stáhnout lekce vybraného období do Excelu">⬇ Excel</button>' +
      '<button id="lmPrint" title="Přehled hodin vybraného období k vytištění nebo uložení do PDF">🖨 Přehled pro rodiče</button>' +
      "</div>";
    lessonsHtml += '<div class="lm-sum">' + escapeHtml(P.label.charAt(0).toUpperCase() + P.label.slice(1)) +
      ": odučeno <b>" + fmtH(P.usedH) + " h</b> (" + P.doneCount + " " + plural(P.doneCount, "lekce", "lekce", "lekcí") + ")" +
      (P.plannedH ? " · naplánováno / nepotvrzeno " + fmtH(P.plannedH) + " h" : "") +
      (P.paidH ? " · zaplaceno " + fmtH(P.paidH) + " h" : "") + "</div>";
    if (P.lessons.length) {
      let lastMonth = "";
      lessonsHtml += '<div class="lessons-scroll">';
      P.lessons.forEach((l) => {
        if (cardMonth === "all") {
          const mKey = monthKeyOf(l.date);
          if (mKey !== lastMonth) {
            lastMonth = mKey;
            lessonsHtml += '<div class="lesson-month">' + monthKeyLabel(mKey).toUpperCase() +
              " · odučeno " + fmtH(cardPeriod(openCard, mKey).usedH) + " h</div>";
          }
        }
        const ok = l.charged > 0;
        lessonsHtml += '<div class="lesson-row' + (ok ? "" : " not-charged") + '"><span class="d">' +
          l.date.getDate() + ". " + (l.date.getMonth() + 1) + ". " + (l.time ? l.time.slice(0, 5) : "") + "</span>" +
          '<span class="s">' + escapeHtml(l.subject) + " · " + escapeHtml(l.lector) +
          ' <span class="st">' + (ok ? "✓ " : "") + escapeHtml(l.state) + "</span></span>" +
          '<span class="h">' + fmtH(ok ? l.charged : l.hours) + " h</span></div>";
      });
      lessonsHtml += "</div>";
    } else {
      lessonsHtml += '<span style="font-size:12px;color:#999;">V tomto období žádné lekce.</span>';
    }
  }

  // Celá karta ve dvou sloupcích (údaje | platby+výuka) – ať se vejde bez rolování.
  let html = stateHtml;
  if (openId) {
    html += '<div class="card-main">' +
      '<div class="card-col">' + fieldsHtml + "</div>" +
      '<div class="card-col">' + payHtml + lessonsHtml + "</div>" +
      "</div>";
  } else {
    html += fieldsHtml +
      '<p style="font-size:12.5px;color:#777;">Po uložení karty půjde přidat první platba (kredit hodin).</p>';
  }

  $("cardBody").innerHTML = html;
  $("cardSaved").textContent = "";
  // Smazat jde jen uloženou kartu.
  $("cardDelete").classList.toggle("hidden", !openId);

  // handlery uvnitř karty
  document.querySelectorAll("#cardBody [data-payid]").forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm("Smazat tuto platbu?")) return;
      try {
        await kt.deletePayment(b.dataset.payid);
        openCard = await kt.getCard(openId);
        renderCard();
        refreshList();
      } catch (err) { alert("Smazání selhalo: " + (err.message || err)); }
    };
  });
  // Přepínání měsíců v historii lekcí – načtené je všechno, jen se překreslí.
  const lmSel = $("lmSel");
  if (lmSel) {
    const go = (key) => {
      // Rolování karty se při překreslení nesmí vrátit nahoru.
      const body = $("cardBody"), top = body.scrollTop;
      cardMonth = key; renderCard(); body.scrollTop = top;
    };
    lmSel.onchange = () => go(lmSel.value);
    const months = [...lmSel.options].map((o) => o.value).filter((v) => v !== "all");
    $("lmPrev").onclick = () => { const i = months.indexOf(cardMonth); if (i >= 0 && i < months.length - 1) go(months[i + 1]); };
    $("lmNext").onclick = () => { const i = months.indexOf(cardMonth); if (i > 0) go(months[i - 1]); };
    $("lmCsv").onclick = exportCardCsv;
    $("lmPrint").onclick = printCardReport;
  }
  const pAdd = $("pAdd");
  if (pAdd) pAdd.onclick = async () => {
    const hours = Number($("pHours").value);
    if (!hours) { alert("Vyplňte kredit hodin (kolik hodin platba předplácí)."); return; }
    try {
      await kt.addPayment({
        student_id: openId,
        paid_at: $("pDate").value || new Date().toISOString().slice(0, 10),
        amount_czk: Number($("pAmount").value) || 0,
        hours_credit: hours,
        method: $("pMethod").value || null,
        note: $("pNote").value.trim() || null,
      });
      openCard = await kt.getCard(openId);
      renderCard();
      refreshList();
    } catch (err) { alert("Uložení platby selhalo: " + (err.message || err)); }
  };
}

async function saveCard() {
  const name = $("kName").value.trim();
  if (!name) { $("cardSaved").textContent = "Jméno je povinné."; return; }
  const fields = {
    name,
    phone: $("kPhone").value.trim() || null,
    category: $("kCategory").value.trim() || null,
    grade: $("kGrade").value.trim() || null,
    subjects: $("kSubjects").value.trim() || null,
    lector_name: $("kLector").value.trim() || null,
    price_hour: Number($("kPrice").value) || null,
    payment_method: $("kMethod").value || null,
    status: $("kStatus").value,
    flag: $("kFlag").value || null,
    contacted: $("kContacted").checked,
    problem: $("kProblem").checked,
    note: $("kNote").value.trim() || null,
  };
  const btn = $("cardSave");
  btn.disabled = true;
  try {
    const isNew = !openId;
    const id = await kt.saveStudent(fields, openId);

    openId = id;

    if (isNew) {
      // Nový klient: karta se zavře a výsledek se ukáže v hlášce nad tabulkou.
      // Platbu přidáte otevřením klienta v seznamu, kam právě přibyl.
      closeCard();
      await refreshList();
      showToast("Klient „" + name + "\u201c uložen. Kredit hodin přidáte otevřením jeho karty.");
      return;
    }

    openCard = await kt.getCard(id);
    renderCard();
    await refreshList();
    $("cardSaved").textContent = "Uloženo ✓";
  } catch (e) {
    $("cardSaved").textContent = "Chyba: " + (e.message || e);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Smazání klienta ----------
// Nejdřív se databáze zeptá „nanečisto", co by zmizelo, a to se ukáže
// v potvrzení – platby jsou finanční záznam a po smazání nejdou dohledat.
// Proběhlé lekce v rozvrhu zůstávají (lektor je odučil a hodiny mu patří),
// jen bez jména klienta.
function paymentWord(n) { return plural(n, "platba", "platby", "plateb"); }
function testWord(n) { return plural(n, "diagnostický test", "diagnostické testy", "diagnostických testů"); }

async function deleteCard() {
  if (!openId) return;
  const s = (openCard && openCard.student) || {};
  const btn = $("cardDelete");
  btn.disabled = true;
  $("cardSaved").textContent = "";
  try {
    const info = await kt.deleteStudent(openId, true);
    const co = [];
    if (info.payments) co.push("• " + info.payments + " " + paymentWord(info.payments) + " a celý kredit hodin");
    if (info.future_lessons) {
      const f = info.future_lessons;
      co.push("• " + f + " " + plural(f, "lekce naplánovaná", "lekce naplánované", "lekcí naplánovaných") +
        " dopředu, kde je sám (ze skupinových lekcí jen vypadne)");
    }
    if (info.tests) co.push("• " + info.tests + " " + testWord(info.tests));
    const name = info.name || s.name;
    const msg =
      "Smazat klienta " + name + " úplně?\n\n" +
      (co.length ? "Smaže se i:\n" + co.join("\n") + "\n\n" : "") +
      "Proběhlé lekce v rozvrhu zůstanou, jen bez jména klienta – lektorům se odučené hodiny neberou.\n\n" +
      "Nejde to vrátit. Když klient jen skončil, stačí v kartě nastavit Stav: bývalý.";
    if (!confirm(msg)) return;

    await kt.deleteStudent(openId, false);
    closeCard();
    await refreshList();
    showToast("Klient „" + name + "“ smazán.");
  } catch (e) {
    $("cardSaved").textContent = "Chyba: " + (e.message || e);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Export CSV (pro Excel) ----------
function exportCsv() {
  const cols = ["Klient", "Telefon", "Kategorie", "Třída/ročník", "Škola", "Předměty", "Lektor/ka",
    "Cena Kč/hod", "Způsob platby", "Zaplaceno hodin", "Zaplaceno Kč",
    "Vyčerpáno hodin", "Zůstatek hodin", "Neodučeno Kč", "Upozornění", "Kontaktováno", "Problémový", "Stav", "Poznámka"];
  const lines = [cols];
  visibleRows().forEach((r) => {
    lines.push([
      r.name, r.phone, r.category, r.grade, r.school, r.subjects, r.lector_name,
      r.price_hour || "", r.payment_method,
      fmtH(r.paid_hours), Math.round(r.paid_czk || 0), fmtH(r.used_hours), fmtH(r.balance_hours),
      Math.round(owedCzk(r)),
      Number(r.balance_hours) <= 0 ? "NÍZKÝ KREDIT" : "ok",
      r.contacted ? "ano" : "", r.problem ? "ano" : "",
      r.status === "former" ? "bývalý" : "aktivní", r.note,
    ]);
  });
  downloadCsv("kartoteka-" + new Date().toISOString().slice(0, 10) + ".csv", lines);
}

// ---------- Hromadný import ----------
async function runImport() {
  const lines = $("impText").value.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) { $("impInfo").textContent = "Vložte alespoň jeden řádek."; return; }
  let ok = 0, bad = 0, dup = 0;
  $("impRun").disabled = true;
  for (const line of lines) {
    const p = line.split(";").map((x) => x.trim());
    if (!p[0]) { bad++; continue; }
    try {
      const id = await kt.saveStudent({
        name: p[0], phone: p[1] || null, category: p[2] || null, grade: p[3] || null,
        subjects: p[4] || null, lector_name: p[5] || null,
        price_hour: Number(p[6]) || null, payment_method: p[7] || null,
        status: "active", note: null,
      }, null);
      const balance = Number(String(p[8] || "").replace(",", "."));
      if (balance) {
        await kt.addPayment({
          student_id: id, paid_at: new Date().toISOString().slice(0, 10),
          amount_czk: 0, hours_credit: balance, method: p[7] || null,
          note: "počáteční zůstatek z Excelu",
        });
      }
      ok++;
    } catch (e) { console.error(line, e); if (e.duplicate) dup++; else bad++; }
  }
  $("impRun").disabled = false;
  $("impInfo").textContent = "Importováno " + ok + " klientů" +
    (dup ? ", " + dup + " už v kartotéce byli (přeskočeno)" : "") +
    (bad ? ", " + bad + " řádků přeskočeno (chyba)" : "") + ".";
  await refreshList();
}

// ---------- Inicializace ----------
window.addEventListener("DOMContentLoaded", async () => {
  $("backLink").href = "index.html" + location.search;

  // Tlačítko se váže hned – nepřihlášenému se schová, odhlašovat nemá co.
  $("ktLogout").onclick = () => pageLogout($("ktLogout"));

  const badge = $("storeBadge");
  const session = await currentUser();
  if (!session) {
    $("lockedBox").classList.remove("hidden");
    $("mainBox").classList.add("hidden");
    $("ktLogout").classList.add("hidden");
    badge.textContent = "nepřihlášeno";
    return;
  }
  // Kartotéka je JEDINÁ věc, kterou auditor nesmí – tím se liší od admina.
  if (session.role !== "admin") {
    $("lockedBox").innerHTML =
      '<h2 style="margin:0 0 8px;">Jen pro administrátora</h2>' +
      '<p style="color:#777;font-size:13.5px;">Kartotéka pracuje s platbami a kreditem ' +
      'klientů, takže do ní vidí jen administrátor – ani auditor sem nemá přístup. ' +
      'Zpět na <a href="index.html">rozvrh</a>.</p>';
    $("lockedBox").classList.remove("hidden");
    $("mainBox").classList.add("hidden");
    badge.textContent = "bez oprávnění";
    return;
  }
  badge.textContent = "databáze";
  badge.style.background = "#e6f4ea"; badge.style.color = "#1e6b30";

  $("ktSearch").addEventListener("input", renderTable);
  $("ktShowFormer").addEventListener("change", renderTable);
  $("ktNewBtn").onclick = () => openCardPanel(null);
  $("ktExportBtn").onclick = exportCsv;
  $("ktImportBtn").onclick = () => { $("impInfo").textContent = ""; $("impModal").classList.remove("hidden"); };
  $("impClose").onclick = () => $("impModal").classList.add("hidden");
  $("impRun").onclick = runImport;
  $("impModal").onclick = (e) => { if (e.target.id === "impModal") $("impModal").classList.add("hidden"); };
  $("overlay").onclick = closeCard;
  $("cardClose").onclick = closeCard;
  $("cardSave").onclick = saveCard;
  $("cardDelete").onclick = deleteCard;

  await refreshList();
});
