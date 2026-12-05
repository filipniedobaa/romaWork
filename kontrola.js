// ---------------------------------------------------------------------------
// Kontrola měsíce: vezme všechny lekce měsíce z rozvrhu a porovná je s tím,
// co se strhlo klientům (credit_log) a co se zapsalo lektorům (work_log).
// Počítá databáze (funkce month_check v migrace_mesicni_kontrola.sql), tady
// se výsledek jen ukazuje. Jen pro administrátora – jsou tu peníze klientů.
// ---------------------------------------------------------------------------

// Nesoulady, které spraví přepočet podle rozvrhu (resync_month). Ostatní
// (lekce bez lektora, zápis bez žáka) musí posoudit člověk.
const FIXABLE = new Set([
  "Kredit klientů nesedí s lekcí",
  "Kredit stržen za neodučenou lekci",
  "Lektor nemá zapsané hodiny za odučenou lekci",
  "Lektor má hodiny za neodučenou lekci",
  "Hodiny lektora nesedí s délkou lekce",
]);

let month = new Date(); month = new Date(month.getFullYear(), month.getMonth(), 1);
let data = null;

const monthIso = () => month.getFullYear() + "-" + String(month.getMonth() + 1).padStart(2, "0") + "-01";
const monthLabel = () => MONTHS[month.getMonth()] + " " + month.getFullYear();
const n = (v) => Number(v || 0);
// Hodiny na setiny – při kontrole se nesmí nic zaokrouhlit do ztracena (1058,75 ne 1058,8).
const h2 = (v) => (Math.round(n(v) * 100) / 100).toLocaleString("cs-CZ", { maximumFractionDigits: 2 });
const czk = (v) => Math.round(n(v)).toLocaleString("cs-CZ") + " Kč";
const same = (a, b) => Math.abs(n(a) - n(b)) < 0.01;
function fmtDT(iso) {
  const d = new Date(iso);
  return d.getDate() + ". " + (d.getMonth() + 1) + ". " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}
function fmtRange(a, b) {
  const t = (iso) => { const d = new Date(iso); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
  const d = new Date(a);
  return [d.getDate() + ". " + (d.getMonth() + 1) + ".", t(a) + "–" + t(b)];
}

async function rpc(name, args) {
  const { data: d, error } = await db().rpc(name, args);
  if (error) {
    const m = String(error.message || error);
    throw new Error(error.code === "PGRST202" || /Could not find the function/i.test(m)
      ? "Kontrola zatím není v databázi – spusťte v Supabase migrace_mesicni_kontrola.sql." : m);
  }
  return d;
}

async function load() {
  $("mName").textContent = monthLabel();
  $("content").innerHTML = '<div class="kc-loading">Načítám ' + escapeHtml(monthLabel().toLowerCase()) + "…</div>";
  try {
    data = await rpc("month_check", { p_month: monthIso() });
    render();
  } catch (e) {
    data = null;
    $("content").innerHTML = '<div class="kc-loading" style="color:#c62828">Kontrolu se nepodařilo načíst: ' + escapeHtml(e.message || e) + "</div>";
  }
}

function check(cls, title, sub, btn) {
  return '<div class="kc-check ' + cls + '"><span class="ic">' + (cls === "ok" ? "✓" : cls === "warn" ? "!" : "✕") + "</span>" +
    '<div class="tx">' + title + (sub ? "<small>" + sub + "</small>" : "") + "</div>" + (btn || "") + "</div>";
}

function render() {
  const S = data.summary, C = data.clients, L = data.lectors;
  const fixable = data.issues.filter((i) => FIXABLE.has(i.typ));
  const noLector = data.issues.filter((i) => i.typ.startsWith("Odučená lekce bez lektora"));
  const noStudent = data.issues.filter((i) => i.typ.startsWith("Zápis bez žáka"));

  // ---------- Kontroly ----------
  let h = '<div class="kc-checks">';
  h += same(C.charged_h, C.expected_h)
    ? check("ok", "Klientům strženo <b>" + h2(C.charged_h) + " h</b> – přesně podle odučených lekcí v rozvrhu.")
    : check("bad", "Klientům strženo " + h2(C.charged_h) + " h, podle rozvrhu má být " + h2(C.expected_h) + " h.", "Rozdíl spraví tlačítko „Opravit podle rozvrhu“ níž.");
  h += same(L.logged_h, L.expected_h)
    ? check("ok", "Lektorům zapsáno <b>" + h2(L.logged_h) + " h</b> – přesně podle odučených lekcí v rozvrhu.")
    : check("bad", "Lektorům zapsáno " + h2(L.logged_h) + " h, podle rozvrhu má být " + h2(L.expected_h) + " h.", "Rozdíl spraví tlačítko „Opravit podle rozvrhu“ níž.");
  h += S.unconfirmed
    ? check("warn", "<b>" + S.unconfirmed + " " + plural(S.unconfirmed, "lekce proběhla", "lekce proběhly", "lekcí proběhlo") +
        " (" + h2(S.unconfirmed_h) + " h), ale " + plural(S.unconfirmed, "není potvrzená", "nejsou potvrzené", "nejsou potvrzené") + " jako odučené.</b>",
        "Klientům se za ně nestrhl kredit a lektorům nezapsaly hodiny. Seznam je níž – co neproběhlo, zrušte v rozvrhu, zbytek potvrďte.",
        '<button id="confirmAll">Označit ' + S.unconfirmed + " jako odučené</button>")
    : check("ok", "Všechny proběhlé lekce jsou potvrzené.");
  h += fixable.length
    ? check("bad", "<b>" + fixable.length + " " + plural(fixable.length, "nesoulad", "nesoulady", "nesouladů") + "</b> mezi rozvrhem a kreditem / hodinami lektorů.",
        "Přepočet srovná kredit klientů i hodiny lektorů přesně podle rozvrhu. Nic nepotvrzuje ani neruší.",
        '<button id="resyncBtn">Opravit podle rozvrhu</button>')
    : check("ok", "Žádné nesoulady mezi rozvrhem, kreditem klientů a hodinami lektorů.");
  if (noLector.length) h += check("warn", noLector.length + " " + plural(noLector.length, "odučená lekce nemá", "odučené lekce nemají", "odučených lekcí nemá") + " lektora – nikomu se za ně nezapsaly hodiny.", "Doplňte lektora u lekce v rozvrhu (seznam níž).");
  if (noStudent.length) h += check("warn", noStudent.length + " " + plural(noStudent.length, "zápis", "zápisy", "zápisů") + " bez žáka má lektor započítané jako odučené hodiny.", "VOLNO, administrativa… Pokud se za ně platit nemá, zrušte u nich v rozvrhu „odučeno“.");
  if (n(L.no_rate)) h += check("warn", n(L.no_rate) + " " + plural(n(L.no_rate), "lektor nemá", "lektoři nemají", "lektorů nemá") + " vyplněnou hodinovou sazbu – výplaty za ně nejsou spočítané.", "Sazbu doplňte v kartotéce lektorů.");
  if (n(C.no_price)) h += check("warn", n(C.no_price) + " " + plural(n(C.no_price), "klient nemá", "klienti nemají", "klientů nemá") + " vyplněnou cenu za hodinu – v hodnotě odučených hodin chybí.", "Cenu doplňte v kartotéce klientů.");
  h += "</div>";

  // ---------- Souhrn ----------
  const margin = n(C.value_czk) - n(L.payout_czk);
  h += '<div class="kc-cards">' +
    '<div class="kc-card"><div class="k">Odučeno lekcí</div><div class="v">' + S.done + '</div><div class="s">' + h2(S.done_h) + " h" +
      (S.future ? " · naplánováno ještě " + S.future + " (" + h2(S.future_h) + " h)" : "") + "</div></div>" +
    '<div class="kc-card"><div class="k">Klienti – vyčerpáno</div><div class="v">' + h2(C.charged_h) + ' h</div><div class="s">v hodnotě ' + czk(C.value_czk) + " (cena z karty)</div></div>" +
    '<div class="kc-card"><div class="k">Lektoři – odučeno</div><div class="v">' + h2(L.logged_h) + ' h</div><div class="s">k výplatě ' + czk(L.payout_czk) + "</div></div>" +
    '<div class="kc-card"><div class="k">Hodnota hodin − výplaty</div><div class="v">' + czk(margin) + '</div><div class="s">' +
      (n(L.no_rate) ? "výplaty bez sazeb nejsou započtené" : "zbývá na provoz") + "</div></div>" +
    "</div>";

  // ---------- Lektoři ----------
  h += '<div class="kc-h">Lektoři – ' + escapeHtml(monthLabel().toLowerCase()) + "</div>";
  h += '<p class="kc-note">Hodiny = výkaz lektora (podklad pro výplatu). Hodiny klientům = kolik se za lekce tohoto lektora strhlo klientům (skupinová lekce se strhne každému žákovi).</p>';
  if (data.per_lector.length) {
    const tot = { lessons: 0, logged: 0, pay: 0, ch: 0, cczk: 0, un: 0 };
    h += '<table class="kc-table"><tr><th>Lektor</th><th class="num">Lekcí</th><th class="num">Hodin</th><th class="num">Sazba Kč/h</th>' +
      '<th class="num">K výplatě</th><th class="num">Hodin klientům</th><th class="num">Hodnota</th><th class="num">Nepotvrzeno</th></tr>';
    data.per_lector.forEach((r) => {
      tot.lessons += n(r.lessons); tot.logged += n(r.logged_h); tot.pay += n(r.payout_czk);
      tot.ch += n(r.client_h); tot.cczk += n(r.client_czk); tot.un += n(r.unconfirmed);
      const off = !same(r.logged_h, r.schedule_h);
      h += "<tr><td>" + escapeHtml(r.lector) + '</td><td class="num">' + r.lessons + "</td>" +
        '<td class="num' + (off ? " warn" : "") + '"' + (off ? ' title="Podle rozvrhu ' + h2(r.schedule_h) + ' h"' : "") + ">" + h2(r.logged_h) + "</td>" +
        '<td class="num' + (n(r.rate) ? "" : " warn") + '">' + (n(r.rate) ? h2(r.rate) : "chybí") + "</td>" +
        '<td class="num">' + czk(r.payout_czk) + '</td><td class="num">' + h2(r.client_h) + "</td>" +
        '<td class="num">' + czk(r.client_czk) + '</td><td class="num' + (n(r.unconfirmed) ? " warn" : "") + '">' + (n(r.unconfirmed) || "") + "</td></tr>";
    });
    h += '<tr class="sum"><td>Celkem</td><td class="num">' + tot.lessons + '</td><td class="num">' + h2(tot.logged) + "</td><td></td>" +
      '<td class="num">' + czk(tot.pay) + '</td><td class="num">' + h2(tot.ch) + '</td><td class="num">' + czk(tot.cczk) + "</td>" +
      '<td class="num">' + (tot.un || "") + "</td></tr></table>";
  } else {
    h += '<div class="kc-empty">V tomto měsíci žádné lekce s lektorem.</div>';
  }

  // ---------- Nepotvrzené lekce ----------
  h += '<div class="kc-h">Proběhlé, ale nepotvrzené lekce</div>';
  if (data.unconfirmed.length) {
    h += '<table class="kc-table"><tr><th>Datum</th><th>Čas</th><th>Žák</th><th>Lektor</th><th>Předmět</th><th class="num">Hodin</th></tr>';
    data.unconfirmed.forEach((u) => {
      const [d, t] = fmtRange(u.starts_at, u.ends_at);
      h += "<tr><td>" + d + "</td><td>" + t + "</td><td>" + escapeHtml(u.students || "—") + "</td><td>" + escapeHtml(u.lector || "—") +
        "</td><td>" + escapeHtml(u.subject || "") + '</td><td class="num">' + h2(u.h) + "</td></tr>";
    });
    h += "</table>";
  } else {
    h += '<div class="kc-empty">Žádné – všechno, co proběhlo, je potvrzené.</div>';
  }

  // ---------- K prověření ----------
  h += '<div class="kc-h">K prověření</div>';
  if (data.issues.length) {
    h += '<table class="kc-table"><tr><th>Co</th><th>Kdy</th><th>Podrobnosti</th></tr>';
    data.issues.forEach((i) => {
      h += "<tr><td>" + escapeHtml(i.typ) + "</td><td>" + fmtDT(i.starts_at) + "</td><td>" + escapeHtml(i.detail || "") + "</td></tr>";
    });
    h += "</table>";
  } else {
    h += '<div class="kc-empty">Nic.</div>';
  }

  $("content").innerHTML = h;

  const ca = $("confirmAll");
  if (ca) ca.onclick = async () => {
    if (!confirm("Označit " + S.unconfirmed + " " + plural(S.unconfirmed, "lekci", "lekce", "lekcí") + " (" + h2(S.unconfirmed_h) +
      " h) z " + monthLabel().toLowerCase() + " jako odučené?\n\nKlientům se strhne kredit a lektorům zapíšou hodiny. " +
      "Lekce, které neproběhly, nejdřív zrušte v rozvrhu.")) return;
    ca.disabled = true;
    try {
      const done = await rpc("confirm_month_lessons", { p_month: monthIso(), p_ids: data.unconfirmed.map((u) => u.id) });
      showToast("Označeno jako odučené: " + done + " " + plural(done, "lekce", "lekce", "lekcí") + ".");
      await load();
    } catch (e) { alert("Nepodařilo se: " + (e.message || e)); ca.disabled = false; }
  };
  const rb = $("resyncBtn");
  if (rb) rb.onclick = async () => {
    if (!confirm("Přepočítat kredit klientů a hodiny lektorů za " + monthLabel().toLowerCase() + " přesně podle rozvrhu?\n\n" +
      "Nic se nepotvrzuje ani neruší, jen se srovnají záznamy s lekcemi v rozvrhu.")) return;
    rb.disabled = true;
    try {
      await rpc("resync_month", { p_month: monthIso() });
      showToast("Přepočítáno podle rozvrhu.");
      await load();
    } catch (e) { alert("Nepodařilo se: " + (e.message || e)); rb.disabled = false; }
  };
}

// Do Excelu bez mezer mezi tisíci – jinak by ho Excel nevzal jako číslo.
const csvH = (v) => String(Math.round(n(v) * 100) / 100).replace(".", ",");

function exportCsv() {
  if (!data) return;
  const S = data.summary, C = data.clients, L = data.lectors;
  const rows = [["Kontrola měsíce", monthLabel()], [],
    ["Odučeno lekcí", S.done], ["Odučeno hodin", csvH(S.done_h)],
    ["Nepotvrzeno lekcí", S.unconfirmed], ["Nepotvrzeno hodin", csvH(S.unconfirmed_h)],
    ["Klientům strženo hodin", csvH(C.charged_h)], ["Podle rozvrhu má být", csvH(C.expected_h)], ["Hodnota (Kč)", Math.round(n(C.value_czk))],
    ["Lektorům zapsáno hodin", csvH(L.logged_h)], ["Podle rozvrhu má být", csvH(L.expected_h)], ["K výplatě (Kč)", Math.round(n(L.payout_czk))],
    [], ["Lektor", "Lekcí", "Hodin", "Sazba Kč/h", "K výplatě Kč", "Hodin klientům", "Hodnota Kč", "Nepotvrzeno"]];
  data.per_lector.forEach((r) => rows.push([r.lector, r.lessons, csvH(r.logged_h), n(r.rate) ? csvH(r.rate) : "",
    Math.round(n(r.payout_czk)), csvH(r.client_h), Math.round(n(r.client_czk)), n(r.unconfirmed) || ""]));
  if (data.unconfirmed.length) {
    rows.push([], ["Nepotvrzené lekce"], ["Datum", "Čas", "Žák", "Lektor", "Předmět", "Hodin"]);
    data.unconfirmed.forEach((u) => rows.push([...fmtRange(u.starts_at, u.ends_at), u.students || "", u.lector || "", u.subject || "", csvH(u.h)]));
  }
  if (data.issues.length) {
    rows.push([], ["K prověření"], ["Co", "Kdy", "Podrobnosti"]);
    data.issues.forEach((i) => rows.push([i.typ, fmtDT(i.starts_at), i.detail || ""]));
  }
  downloadCsv("kontrola-" + monthIso().slice(0, 7) + ".csv", rows);
}

document.addEventListener("DOMContentLoaded", async () => {
  $("backLink").href = "index.html" + location.search;
  $("ktLink").href = "kartoteka.html" + location.search;
  $("lekLink").href = "kartoteka-lektori.html" + location.search;
  $("ktLogout").onclick = () => pageLogout($("ktLogout"));

  const session = await currentUser();
  if (!session || session.role !== "admin") {
    $("lockedBox").innerHTML = '<h2 style="margin:0 0 8px;">Jen pro administrátora</h2>' +
      '<p style="color:#777;font-size:13.5px;">Kontrola měsíce pracuje s platbami klientů a výplatami lektorů. ' +
      'Přihlaste se přes <a href="index.html">rozvrh</a> účtem administrátora.</p>';
    $("lockedBox").classList.remove("hidden");
    $("mainBox").classList.add("hidden");
    if (!session) $("ktLogout").classList.add("hidden");
    return;
  }
  $("mPrev").onclick = () => { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); load(); };
  $("mNext").onclick = () => { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); load(); };
  $("reloadBtn").onclick = () => (mode === "clients" ? loadClients() : load());
  $("csvBtn").onclick = () => (mode === "clients" ? exportClientsCsv() : exportCsv());
  $("tabMonth").onclick = () => setMode("month");
  $("tabClients").onclick = () => setMode("clients");
  $("cSearch").addEventListener("input", renderClients);
  $("cOnly").addEventListener("change", renderClients);
  $("cFormer").addEventListener("change", renderClients);
  await load();
});

// ===========================================================================
// Záložka Klienti: vyúčtování každého klienta zvlášť (funkce clients_check).
// Zaplaceno, odučeno, zůstatek v hodinách i v korunách (cena z karty), rozpis
// odučených hodin po měsících a upozornění, kde něco nesedí.
// ===========================================================================
let mode = "month";
let clients = null;

function setMode(m) {
  mode = m;
  $("tabMonth").classList.toggle("on", m === "month");
  $("tabClients").classList.toggle("on", m === "clients");
  $("monthNav").classList.toggle("hidden", m !== "month");
  ["cSearch", "cOnlyLbl", "cFormerLbl"].forEach((id) => $(id).classList.toggle("hidden", m !== "clients"));
  if (m === "clients") { if (clients) renderClients(); else loadClients(); }
  else if (data) render(); else load();
}

async function loadClients() {
  $("content").innerHTML = '<div class="kc-loading">Počítám vyúčtování všech klientů…</div>';
  try {
    clients = await rpc("clients_check", {});
    renderClients();
  } catch (e) {
    clients = null;
    $("content").innerHTML = '<div class="kc-loading" style="color:#c62828">Vyúčtování se nepodařilo načíst: ' + escapeHtml(e.message || e) + "</div>";
  }
}

// Upozornění u klienta. bad = chyba v datech, kterou je potřeba opravit;
// info = jen pro přehled (nepočítá se do „jen s upozorněním").
function clientFlags(r) {
  const f = [];
  const price = n(r.price), bal = n(r.paid_h) - n(r.used_h);
  if (!same(r.used_h, r.sched_done_h)) f.push({ bad: true, t: "stržený kredit " + h2(r.used_h) + " h nesedí s rozvrhem " + h2(r.sched_done_h) + " h" });
  if (r.similar) f.push({ bad: true, t: "možná dvojí karta – podobné jméno: " + r.similar });
  if (r.status === "former" && n(r.future_h) > 0) f.push({ bad: true, t: "vedený jako bývalý, ale má v rozvrhu naplánováno " + h2(r.future_h) + " h" });
  if (n(r.used_h) > 0 && !price) f.push({ bad: true, t: "chybí cena za hodinu" });
  if (n(r.used_h) > 0 && !n(r.pays)) f.push({ bad: true, t: "odučeno bez jediné platby" });
  if (bal < 0) f.push({ t: "dluží " + h2(-bal) + " h" + (price ? " (" + czk(-bal * price) + ")" : "") });
  if (n(r.unconf_h) > 0) f.push({ t: "proběhlé nepotvrzené lekce " + h2(r.unconf_h) + " h (nestrženo)" });
  if (n(r.real_h) > 0 && price && Math.abs(n(r.real_czk) / n(r.real_h) - price) > 1) {
    f.push({ t: "platil po " + Math.round(n(r.real_czk) / n(r.real_h)) + " Kč/h, v kartě je " + price + " Kč/h" });
  }
  if (n(r.zero_pays)) f.push({ info: true, t: n(r.zero_pays) + "× platba bez částky (převod / počáteční zůstatek)" });
  return f;
}

function visibleClients() {
  const q = $("cSearch").value.trim().toLowerCase();
  return (clients || []).filter((r) =>
    ($("cFormer").checked || r.status !== "former" || clientFlags(r).some((f) => f.bad)) &&
    (!q || String(r.name).toLowerCase().includes(q)) &&
    (!$("cOnly").checked || clientFlags(r).some((f) => !f.info)));
}

function clientMoney(r) {
  const price = n(r.price), bal = n(r.paid_h) - n(r.used_h);
  return { price, bal, usedCzk: n(r.used_h) * price, balCzk: bal * price };
}

function renderClients() {
  if (!clients) return;
  const all = clients;
  const rows = visibleClients();
  const bad = all.filter((r) => clientFlags(r).some((f) => f.bad));
  const credOk = all.every((r) => same(r.used_h, r.sched_done_h));
  const T = { paidH: 0, paidCzk: 0, usedH: 0, usedCzk: 0, owe: 0, debt: 0, unconf: 0, fut: 0 };
  all.forEach((r) => {
    const m = clientMoney(r);
    T.paidH += n(r.paid_h); T.paidCzk += n(r.paid_czk); T.usedH += n(r.used_h); T.usedCzk += m.usedCzk;
    if (m.balCzk > 0) T.owe += m.balCzk; else T.debt -= m.balCzk;
    T.unconf += n(r.unconf_h); T.fut += n(r.future_h);
  });

  let h = '<div class="kc-checks">';
  h += credOk
    ? check("ok", "U všech " + all.length + " klientů sedí stržený kredit přesně s odučenými lekcemi v rozvrhu.")
    : check("bad", "U některých klientů stržený kredit nesedí s rozvrhem – jsou označení červeně.", "Spraví to „Opravit podle rozvrhu“ v záložce Měsíc.");
  h += bad.length
    ? check("bad", "<b>" + bad.length + " " + plural(bad.length, "klient má", "klienti mají", "klientů má") + " chybu v datech</b> (dvojí karta, chybí cena, odučeno bez platby…).",
        "Zaškrtněte „jen s upozorněním“ – červené položky je potřeba opravit v kartotéce nebo v rozvrhu.")
    : check("ok", "Žádné chyby v kartách klientů.");
  h += T.unconf
    ? check("warn", "Proběhlé, ale nepotvrzené lekce: " + h2(T.unconf) + " h – klientům se zatím nestrhly.", "Potvrdit je jde v záložce Měsíc.")
    : check("ok", "Všechny proběhlé lekce jsou potvrzené.");
  h += "</div>";

  h += '<div class="kc-cards">' +
    '<div class="kc-card"><div class="k">Zaplaceno celkem</div><div class="v">' + czk(T.paidCzk) + '</div><div class="s">' + h2(T.paidH) + " h kreditu</div></div>" +
    '<div class="kc-card"><div class="k">Odučeno celkem</div><div class="v">' + h2(T.usedH) + ' h</div><div class="s">v hodnotě ' + czk(T.usedCzk) + " (cena z karty)</div></div>" +
    '<div class="kc-card"><div class="k">Dlužíme klientům</div><div class="v">' + czk(T.owe) + '</div><div class="s">zaplacené, zatím neodučené hodiny</div></div>' +
    '<div class="kc-card"><div class="k">Klienti dluží nám</div><div class="v">' + czk(T.debt) + '</div><div class="s">odučeno víc, než zaplatili</div></div>' +
    "</div>";

  h += '<div class="kc-h">Klienti (' + rows.length + ")</div>";
  h += '<p class="kc-note">Zůstatek = zaplacené hodiny − odučené hodiny. Koruny = hodiny × cena z karty klienta. ' +
    "Odučené hodiny jsou jen potvrzené lekce z rozvrhu, nepotvrzené a naplánované jsou zvlášť.</p>";
  h += '<table class="kc-table"><tr><th>Klient</th><th class="num">Kč/h</th><th class="num">Zaplaceno h</th><th class="num">Zaplaceno Kč</th>' +
    '<th class="num">Odučeno h</th><th class="num">Odučeno Kč</th><th class="num">Zůstatek h</th><th class="num">Zůstatek Kč</th>' +
    '<th class="num">Nepotvrz. h</th><th class="num">Naplán. h</th><th>Upozornění</th></tr>';
  rows.forEach((r) => {
    const m = clientMoney(r);
    const fl = clientFlags(r);
    h += "<tr><td>" + escapeHtml(r.name) + (r.status === "former" ? ' <span style="color:#999">(bývalý)</span>' : "") + "</td>" +
      '<td class="num">' + (m.price ? h2(m.price) : '<span style="color:#c62828">chybí</span>') + "</td>" +
      '<td class="num">' + h2(r.paid_h) + '</td><td class="num">' + czk(r.paid_czk) + "</td>" +
      '<td class="num">' + h2(r.used_h) + '</td><td class="num">' + czk(m.usedCzk) + "</td>" +
      '<td class="num' + (m.bal < 0 ? " neg" : "") + '">' + h2(m.bal) + '</td><td class="num' + (m.bal < 0 ? " neg" : "") + '">' + czk(m.balCzk) + "</td>" +
      '<td class="num">' + (n(r.unconf_h) ? h2(r.unconf_h) : "") + '</td><td class="num">' + (n(r.future_h) ? h2(r.future_h) : "") + "</td>" +
      '<td class="flags">' + fl.map((f) => f.bad ? '<span class="bad">' + escapeHtml(f.t) + "</span>" : escapeHtml(f.t)).join("<br>") + "</td></tr>";
  });
  h += "</table>";
  $("content").innerHTML = h;
}

// Excel: řádek = klient, sloupce s penězi + odučené hodiny po jednotlivých měsících.
function exportClientsCsv() {
  if (!clients) return;
  const rows = visibleClients();
  const months = [...new Set(rows.flatMap((r) => Object.keys(r.months || {})))].sort();
  const mLabel = (k) => { const [y, m] = k.split("-").map(Number); return "Odučeno h – " + MONTHS[m - 1] + " " + y; };
  const lines = [["Klient", "Stav", "Telefon", "Způsob platby", "Cena Kč/h", "Zaplaceno h", "Zaplaceno Kč", "Odučeno h", "Odučeno Kč",
    "Zůstatek h", "Zůstatek Kč", "Nepotvrzeno h", "Naplánováno h", "Poslední platba", "Poslední lekce",
    ...months.map(mLabel), "Upozornění"]];
  rows.forEach((r) => {
    const m = clientMoney(r);
    lines.push([r.name, r.status === "former" ? "bývalý" : "aktivní", r.phone || "", r.method || "", m.price || "",
      csvH(r.paid_h), Math.round(n(r.paid_czk)), csvH(r.used_h), Math.round(m.usedCzk), csvH(m.bal), Math.round(m.balCzk),
      csvH(r.unconf_h), csvH(r.future_h), r.last_paid ? fmtDateCz(r.last_paid) : "", r.last_lesson ? fmtDateCz(r.last_lesson) : "",
      ...months.map((k) => csvH((r.months || {})[k] || 0)),
      clientFlags(r).map((f) => f.t).join("; ")]);
  });
  const sum = (f) => rows.reduce((a, r) => a + f(r), 0);
  lines.push([], ["Celkem", "", "", "", "", csvH(sum((r) => n(r.paid_h))), Math.round(sum((r) => n(r.paid_czk))),
    csvH(sum((r) => n(r.used_h))), Math.round(sum((r) => clientMoney(r).usedCzk)),
    csvH(sum((r) => clientMoney(r).bal)), Math.round(sum((r) => clientMoney(r).balCzk)),
    csvH(sum((r) => n(r.unconf_h))), csvH(sum((r) => n(r.future_h))), "", "",
    ...months.map((k) => csvH(sum((r) => n((r.months || {})[k])))), ""]);
  const d = new Date();
  downloadCsv("vyuctovani-klientu-" + d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0") + ".csv", lines);
}
